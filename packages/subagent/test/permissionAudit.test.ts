import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { runAgent, type AgentDeps } from "@codepilot/agentloop/agent.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { permissionInputHash } from "@codepilot/permissions/permissionAudit.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { PermissionClassifier } from "@codepilot/permissions/permissionClassifier.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { redactSecrets } from "@codepilot/trust/redact.js";

class BashThenDone implements ChatProvider {
  readonly name = "scripted";
  defaultModel = "m";
  smallModel = "m";
  calls: StreamChatOptions[] = [];
  constructor(private readonly command: string) {}
  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls.push(opts);
    if (this.calls.length === 1) {
      yield {
        kind: "tool_call",
        messageId: "m1",
        toolCall: { id: "tc1", name: "bash", input: { command: this.command } },
      } as StreamEvent;
      yield { kind: "done", finishReason: "tool_use" };
      return;
    }
    yield { kind: "text_delta", messageId: "m2", text: "done" };
    yield { kind: "done", finishReason: "stop" };
  }
}

function makeDeps(cwd: string, provider: ChatProvider, extra: Partial<AgentDeps> = {}): AgentDeps {
  const tools = new ToolRegistry();
  tools.register({
    name: "bash",
    description: "run a shell command",
    inputSchema: z.object({
      command: z.string(),
      escalate_sandbox: z.boolean().optional(),
    }),
    permission: "execute" as const,
    async execute(input: { command: string }) {
      return { content: `ran: ${input.command}` };
    },
  });
  return {
    provider,
    tools,
    artifacts: new ArtifactStore(join(cwd, ".codepilot", "artifacts")),
    permissions: new PermissionEngine({ permissionMode: "ask" }),
    redactText: redactSecrets,
    config: { model: "m", permissionMode: "ask" } as never,
    cwd,
    ...extra,
  };
}

function auditEvents(events: Event[]): Extract<Event, { type: "permission_decision" }>[] {
  return events.filter((e): e is Extract<Event, { type: "permission_decision" }> => e.type === "permission_decision");
}

let cwd: string;
afterEach(() => {
  if (cwd) rmSync(cwd, { recursive: true, force: true });
});

describe("durable permission audit", () => {
  it("records a user always grant with session scope and policy provenance, without raw input", async () => {
    cwd = mkdtempSync(join(tmpdir(), "cp-permaudit-user-"));
    const deps = makeDeps(cwd, new BashThenDone("npm test"), {
      onPermissionRequest: async () => "always",
    });
    const initialPolicyVersion = deps.permissions.policyAuditRevision;
    const r = await runAgent({ history: [], userText: "go" }, deps);
    const rows = auditEvents(r.events);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      toolCallId: "tc1",
      tool: "bash",
      decision: "allow",
      source: "user",
      scope: "session",
      matrixStep: "mode-network-sandbox-defaults",
      policyVersion: initialPolicyVersion,
      inputHash: permissionInputHash({ command: "npm test" }),
    });
    expect(rows[0].cause?.kind).toBeDefined();
    // No second copy of the raw input: correlation stays one-way via inputHash.
    // The granted rules themselves are not raw input — they are the derived
    // policy artifact (the same content an always-project grant persists to
    // plaintext config), recorded so the chain alone reconstructs the vouch.
    expect(rows[0]).not.toHaveProperty("toolInput");
    expect(rows[0]).not.toHaveProperty("input");
    expect(rows[0].grantedRules?.length).toBeGreaterThan(0);
    for (const rule of rows[0].grantedRules ?? []) {
      expect(rule.startsWith("bash(") || rule.length > 0).toBe(true);
    }
  });

  it("records direct rule decisions as rule-backed", async () => {
    cwd = mkdtempSync(join(tmpdir(), "cp-permaudit-rule-"));
    const deps = makeDeps(cwd, new BashThenDone("npm test"));
    deps.permissions = new PermissionEngine({
      permissionMode: "ask",
      permissions: { allow: ["bash(npm test *)"] },
    });
    const r = await runAgent({ history: [], userText: "go" }, deps);
    expect(auditEvents(r.events)[0]).toMatchObject({
      decision: "allow",
      source: "rule",
      scope: "rule",
      cause: { kind: "allow-rule", detail: "bash(npm test *)" },
      matrixStep: "allow-rules",
    });
  });

  it("records classifier allows as classifier/auto", async () => {
    cwd = mkdtempSync(join(tmpdir(), "cp-permaudit-classifier-"));
    const classifier: PermissionClassifier = {
      classify: async () => ({ decision: "allow" }),
    };
    const onPermissionRequest = vi.fn(async () => "deny" as const);
    const deps = makeDeps(cwd, new BashThenDone("npm test"), {
      permissionClassifier: classifier,
      onPermissionRequest,
    });
    deps.permissions.setMode("auto");
    const r = await runAgent({ history: [], userText: "go" }, deps);
    expect(onPermissionRequest).not.toHaveBeenCalled();
    expect(auditEvents(r.events)[0]).toMatchObject({
      decision: "allow",
      source: "classifier",
      scope: "auto",
      reason: "classifier allow",
    });
  });

  it("records headless denial instead of silently inheriting a misleading allow scope", async () => {
    cwd = mkdtempSync(join(tmpdir(), "cp-permaudit-headless-"));
    const r = await runAgent({ history: [], userText: "go" }, makeDeps(cwd, new BashThenDone("npm test")));
    expect(auditEvents(r.events)[0]).toMatchObject({
      decision: "deny",
      source: "headless",
      scope: "once",
      reason: "headless permission request denied",
    });
  });

  it("records dont-ask denials as mode decisions", async () => {
    cwd = mkdtempSync(join(tmpdir(), "cp-permaudit-dontask-"));
    const deps = makeDeps(cwd, new BashThenDone("npm test"));
    deps.permissions.setMode("dont-ask");
    const r = await runAgent({ history: [], userText: "go" }, deps);
    expect(auditEvents(r.events)[0]).toMatchObject({
      decision: "deny",
      source: "mode",
      scope: "auto",
      reason: "dont-ask mode",
    });
  });
});

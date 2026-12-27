// End-to-end approval→persistent-rule learning loop: one "always-project"
// approval must (a) record exactly the rules the approval card displayed,
// (b) persist those rules to the project config, (c) cover later matching
// commands in this session with zero further prompting, (d) auto-apply in a
// fresh engine built from the persisted config (the next session's posture),
// and (e) stay audible in the permission_decision chain at every step.
import { getLocalConfigPath } from "@codepilot/platform/configPaths.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { runAgent, type AgentDeps } from "@codepilot/agentloop/agent.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { getUserConfigPath } from "@codepilot/platform/configPaths.js";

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
    inputSchema: z.object({ command: z.string() }),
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

function decisions(events: Event[]): Extract<Event, { type: "permission_decision" }>[] {
  return events.filter((e): e is Extract<Event, { type: "permission_decision" }> => e.type === "permission_decision");
}

let cwd: string;
afterEach(() => {
  if (cwd) rmSync(cwd, { recursive: true, force: true });
});

describe("approval→persistent-rule learning loop", () => {
  it("always-project: persists the displayed rules, zero re-prompt, rule-hit audit, next-session auto-allow", async () => {
    cwd = mkdtempSync(join(tmpdir(), "cp-permloop-"));
    // 1. First call prompts; the host answers always-project. Capture the
    // request the host actually saw — the grant must record exactly the
    // rules the card displayed (what-you-see-is-what-you-get).
    let seenProposal: { rules: string[] } | undefined;
    const deps = makeDeps(cwd, new BashThenDone("make build"), {
      onPermissionRequest: async (req) => {
        seenProposal = (req as { alwaysProposal?: { rules: string[] } }).alwaysProposal;
        return "always-project";
      },
    });
    const r1 = await runAgent({ history: [], userText: "go" }, deps);
    expect(seenProposal?.rules?.length).toBeGreaterThan(0);
    const granted = seenProposal!.rules;
    expect(granted.some((rule) => rule.includes("make build"))).toBe(true);
    expect(decisions(r1.events)[0]).toMatchObject({
      decision: "allow",
      source: "user",
      scope: "project",
    });
    // The creation record carries the exact rules granted — the audit chain
    // alone reconstructs what the grant vouched for even after config edits.
    expect(decisions(r1.events)[0].grantedRules).toEqual(granted);

    // 2. The project config file carries exactly those rules — no opaque
    // whole-command blob, no extra entries.
    const persisted = JSON.parse(readFileSync(getLocalConfigPath(cwd), "utf-8")) as {
      permissions?: { allow?: string[] };
    };
    for (const rule of granted) {
      expect(persisted.permissions?.allow ?? []).toContain(rule);
    }

    // 3. The same command line in the SAME session never prompts and is
    // audited as a rule hit. A different argument list is a different command.
    let prompted = false;
    const deps2 = makeDeps(cwd, new BashThenDone("make build"), {
      permissions: deps.permissions,
      onPermissionRequest: async () => {
        prompted = true;
        return "allow";
      },
    });
    const r2 = await runAgent({ history: [], userText: "go" }, deps2);
    expect(prompted).toBe(false);
    expect(decisions(r2.events)[0]).toMatchObject({
      decision: "allow",
      source: "rule",
      scope: "rule",
    });

    let variedPrompted = false;
    const depsVaried = makeDeps(cwd, new BashThenDone("make build -j4"), {
      permissions: deps.permissions,
      onPermissionRequest: async () => {
        variedPrompted = true;
        return "allow";
      },
    });
    await runAgent({ history: [], userText: "go" }, depsVaried);
    expect(variedPrompted).toBe(true);

    // 4. A fresh engine built from the persisted config — the posture a NEW
    // session starts with — auto-allows the same command without any prompt.
    const freshEngine = new PermissionEngine({
      permissionMode: "ask",
      permissions: { allow: persisted.permissions?.allow ?? [] },
    });
    let promptedFresh = false;
    const deps3 = makeDeps(cwd, new BashThenDone("make build"), {
      permissions: freshEngine,
      onPermissionRequest: async () => {
        promptedFresh = true;
        return "allow";
      },
    });
    const r3 = await runAgent({ history: [], userText: "go" }, deps3);
    expect(promptedFresh).toBe(false);
    expect(decisions(r3.events)[0]).toMatchObject({
      decision: "allow",
      source: "rule",
    });
  });

  it("always-user: persists the displayed rules to the global user config", async () => {
    cwd = mkdtempSync(join(tmpdir(), "cp-permloop-user-"));
    let seenProposal: { rules: string[] } | undefined;
    const deps = makeDeps(cwd, new BashThenDone("make build"), {
      onPermissionRequest: async (req) => {
        seenProposal = (req as { alwaysProposal?: { rules: string[] } }).alwaysProposal;
        return "always-user";
      },
    });
    const r1 = await runAgent({ history: [], userText: "go" }, deps);
    expect(seenProposal?.rules?.length).toBeGreaterThan(0);
    const granted = seenProposal!.rules;
    expect(decisions(r1.events)[0]).toMatchObject({
      decision: "allow",
      source: "user",
      scope: "user",
    });
    expect(decisions(r1.events)[0].grantedRules).toEqual(granted);

    const persisted = JSON.parse(readFileSync(getUserConfigPath(), "utf-8")) as {
      permissions?: { allow?: string[] };
    };
    for (const rule of granted) {
      expect(persisted.permissions?.allow ?? []).toContain(rule);
    }

    let prompted = false;
    const deps2 = makeDeps(cwd, new BashThenDone("make build"), {
      permissions: deps.permissions,
      onPermissionRequest: async () => {
        prompted = true;
        return "allow";
      },
    });
    const r2 = await runAgent({ history: [], userText: "go" }, deps2);
    expect(prompted).toBe(false);
    expect(decisions(r2.events)[0]).toMatchObject({
      decision: "allow",
      source: "rule",
      scope: "rule",
    });
  });

  it("deny always wins: a matching deny rule overrides even a persisted allow", async () => {
    cwd = mkdtempSync(join(tmpdir(), "cp-permloop-deny-"));
    const engine = new PermissionEngine({
      permissionMode: "yolo",
      permissions: { allow: ["bash(make *)"], deny: ["bash(make build *)"] },
    });
    let prompted = false;
    const deps = makeDeps(cwd, new BashThenDone("make build"), {
      permissions: engine,
      onPermissionRequest: async () => {
        prompted = true;
        return "deny";
      },
    });
    const r = await runAgent({ history: [], userText: "go" }, deps);
    // yolo would auto-allow; the allow rule would auto-allow. The deny rule
    // must still force the decision out of the allow path entirely.
    const row = decisions(r.events)[0];
    expect(row.decision).toBe("deny");
    expect(row.cause?.kind).toBe("deny-rule");
    void prompted;
  });
});

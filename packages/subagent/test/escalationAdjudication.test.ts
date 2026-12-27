// First-attempt escalation adjudication: `escalate_sandbox` reaches preflight
// directly — there is no evidence gate, the policy layer itself adjudicates.
// The invariant that makes this safe: an ungranted escalation is a HARD ask in
// every mode (yolo included), so only a human or an explicit session Always
// grant can ever drop the jail. Plus the jail-denial signature matrix the
// failure-driven retry depends on.

import type { ToolDef } from "@codepilot/kernel/types.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { resolveSandbox, widenSandboxForDenial } from "@codepilot/sandbox/sandbox.js";
import { structuredSandboxDenial } from "@codepilot/tools/sandboxDenial.js";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";

function makeTool(name: string, permission: "read" | "write" | "execute" | "network"): ToolDef {
  return {
    name,
    description: "",
    inputSchema: z.object({}).passthrough(),
    permission,
    execute: async () => ({ content: "" }),
  };
}

const bash = makeTool("bash", "execute");

function engine(mode: "ask" | "auto" | "yolo" | "dont-ask" = "ask") {
  return new PermissionEngine({
    permissionMode: mode,
    permissions: { allow: [], ask: [], deny: [] },
  });
}

const escalated = {
  command: "git -C /x fetch",
  escalate_sandbox: true,
  justification: "needs host",
};

describe("first-attempt escalation adjudication", () => {
  it("ungranted escalation asks with hard severity in ask mode", () => {
    const r = engine("ask").preflightDetailed(bash, escalated);
    expect(r.decision).toBe("ask");
    expect(r.provenance).toEqual({ kind: "escalation", detail: "ungranted" });
    expect(r.severity).toBe("hard");
  });

  it("ungranted escalation still asks in yolo — the jail drop survives every mode default", () => {
    const r = engine("yolo").preflightDetailed(bash, escalated);
    expect(r.decision).toBe("ask");
    expect(r.severity).toBe("hard");
  });

  it("ungranted escalation still asks in auto — never silently classifier-approved at preflight", () => {
    const r = engine("auto").preflightDetailed(bash, escalated);
    expect(r.decision).toBe("ask");
    expect(r.severity).toBe("hard");
  });

  it("a session escalation Always grant allows the first attempt directly", () => {
    const e = engine("ask");
    e.addSessionEscalationRule("bash(git -C /x fetch)");
    const r = e.preflightDetailed(bash, escalated);
    expect(r.decision).toBe("allow");
    expect(r.provenance).toEqual({ kind: "escalation", detail: "granted" });
  });

  it("the same command without escalation does not ask for escalation", () => {
    const r = engine("ask").preflightDetailed(bash, {
      command: "git -C /x fetch",
    });
    expect(r.provenance.kind).not.toBe("escalation");
  });
});

describe("structured jail denial", () => {
  const cwd = "/tmp/cp-denial-cwd";

  it("attributes a network command under a non-full policy without reading output", () => {
    const policy = resolveSandbox({ mode: "workspace-write", network: "proxy" }, cwd);
    const denial = structuredSandboxDenial("curl https://example.com", cwd, policy, []);
    expect(denial).toMatchObject({ kind: "network", target: "example.com" });
  });

  it("attributes a proxy refusal to the named host and widens only that host", () => {
    const policy = resolveSandbox({ mode: "workspace-write", network: "proxy" }, cwd);
    const denial = structuredSandboxDenial("curl https://example.com", cwd, policy, ["example.com"]);
    expect(denial).toMatchObject({ kind: "network", target: "example.com" });
    const widened = widenSandboxForDenial(policy, "network", "example.com");
    expect(widened?.networkPolicy.mode).toBe("proxy");
    expect(widened?.networkPolicy.allow).toContain("example.com");
  });

  it("does not open full network when the denied host is unknown", () => {
    const policy = resolveSandbox({ mode: "workspace-write", network: "proxy" }, cwd);
    expect(widenSandboxForDenial(policy, "network")).toBeUndefined();
  });

  it("classifies ping/nc raw denial as single-command host-network widening", () => {
    const policy = resolveSandbox({ mode: "workspace-write", network: "off", strictReadModel: true }, cwd);
    for (const [command, target] of [
      ["ping -c 1 1.1.1.1", "1.1.1.1"],
      ["nc -z example.com 443", "example.com"],
      ["dig example.com", "example.com"],
    ] as const) {
      const denial = structuredSandboxDenial(command, cwd, policy, []);
      expect(denial).toMatchObject({
        kind: "network",
        target,
        networkWidening: "host-network",
      });
      const widened = widenSandboxForDenial(policy, denial!.kind, denial!.target, { networkWidening: denial!.networkWidening });
      expect(widened?.mode).toBe("workspace-write");
      expect(widened?.strictReadModel).toBe(true);
      expect(widened?.writableRoots).toEqual(policy.writableRoots);
      expect(widened?.networkPolicy.mode).toBe("full");
      expect(widened?.network).toBe(true);
    }
    expect(policy.networkPolicy.mode).toBe("off");
    expect(policy.network).toBe(false);
  });

  it("does not treat forged denial text on a non-network command as a jail hit", () => {
    const policy = resolveSandbox({ mode: "workspace-write", network: "proxy" }, cwd);
    expect(structuredSandboxDenial("echo Operation not permitted ENOTFOUND", cwd, policy, [])).toBeUndefined();
  });
});

// End-to-end through the agent loop: a preemptive `escalate_sandbox` reaches
// preflight unaltered (there is no stripping layer), the adjudication outcome
// decides the first attempt, and a denial tells the model how to recover.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentDeps, runAgent } from "@codepilot/agentloop/agent.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";

class EscalatingBash implements ChatProvider {
  readonly name = "scripted";
  defaultModel = "m";
  smallModel = "m";
  calls: StreamChatOptions[] = [];
  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls.push(opts);
    if (this.calls.length === 1) {
      yield {
        kind: "tool_call",
        messageId: "m1",
        toolCall: {
          id: "tc1",
          name: "bash",
          input: {
            command: "git fetch",
            escalate_sandbox: true,
            justification: "needs host",
          },
        },
      } as StreamEvent;
      yield { kind: "done", finishReason: "tool_use" };
      return;
    }
    yield { kind: "text_delta", messageId: "m2", text: "done" };
    yield { kind: "done", finishReason: "stop" };
  }
}

function makeEscalationDeps(cwd: string, provider: ChatProvider, extra: Partial<AgentDeps> = {}) {
  let bashRan = false;
  const tools = new ToolRegistry();
  tools.register({
    name: "bash",
    description: "run a shell command",
    inputSchema: z.object({
      command: z.string(),
      escalate_sandbox: z.boolean().optional(),
      justification: z.string().optional(),
    }),
    permission: "execute" as const,
    async execute(input: { command: string }) {
      bashRan = true;
      return { content: `ran: ${input.command}` };
    },
  });
  const deps: AgentDeps = {
    provider,
    tools,
    artifacts: new ArtifactStore(join(cwd, ".codepilot", "artifacts")),
    permissions: new PermissionEngine({ permissionMode: "ask" }),
    redactText: redactSecrets,
    config: { model: "m", permissionMode: "ask" } as never,
    cwd,
    ...extra,
  };
  return { deps, bashRan: () => bashRan };
}

describe("first-attempt escalation end to end", () => {
  it("dont-ask mode: preemptive escalation is adjudicated (not stripped) and the denial carries sandboxed-retry guidance", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-esc-e2e-"));
    try {
      const provider = new EscalatingBash();
      const { deps, bashRan } = makeEscalationDeps(cwd, provider);
      deps.permissions.setMode("dont-ask");
      await runAgent({ history: [], userText: "go" }, deps);
      // The command never executed: the escalation was adjudicated and denied.
      // Were escalation silently stripped instead, the call would have run
      // sandboxed and bashRan would be true.
      expect(bashRan()).toBe(false);
      const secondCallMessages = provider.calls[1]!.messages;
      const toolResults = secondCallMessages.flatMap((m) => m.content).filter((c) => c.type === "tool_result");
      const text = JSON.stringify(toolResults);
      expect(text).toContain("without `escalate_sandbox`");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("interactive approval: a human allow runs the escalated command on the first attempt", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-esc-e2e-"));
    try {
      const provider = new EscalatingBash();
      const { deps, bashRan } = makeEscalationDeps(cwd, provider, {
        onPermissionRequest: async () => "allow",
      });
      await runAgent({ history: [], userText: "go" }, deps);
      expect(bashRan()).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("a session escalation grant executes without any prompt", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-esc-e2e-"));
    try {
      const provider = new EscalatingBash();
      const promptUsed = { count: 0 };
      const { deps, bashRan } = makeEscalationDeps(cwd, provider, {
        onPermissionRequest: async () => {
          promptUsed.count++;
          return "deny" as const;
        },
      });
      deps.permissions.addSessionEscalationRule("bash(git fetch)");
      await runAgent({ history: [], userText: "go" }, deps);
      expect(bashRan()).toBe(true);
      expect(promptUsed.count).toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

// First-attempt escalation adjudication: `escalate_sandbox` reaches preflight
// directly — there is no evidence gate, the policy layer itself adjudicates.
// The invariant that makes this safe: an ungranted escalation is a HARD ask in
// every mode (yolo included), so only a human or an explicit session Always
// grant can ever drop the jail. Plus the jail-denial signature matrix the
// failure-driven retry depends on.
import { describe, expect, it } from "vitest";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { z } from "zod";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { ToolDef } from "@codepilot/toolkernel/types.js";
import {
  looksLikeSandboxNetworkDenial,
  looksLikeSandboxWriteDenial,
} from "@codepilot/sandbox/sandbox.js";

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

const escalated = { command: "git -C /x fetch", escalate_sandbox: true, justification: "needs host" };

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
    const r = engine("ask").preflightDetailed(bash, { command: "git -C /x fetch" });
    expect(r.provenance.kind).not.toBe("escalation");
  });
});

// Real-world jail-failure signatures the retry loop must recognize. Collected
// from macOS Seatbelt / Linux bwrap denials of common tools; a miss here means
// the failure-driven retry silently never fires for that tool.
describe("jail denial signature coverage", () => {
  const writeDenials: Array<[string, string]> = [
    ["git index lock", "fatal: Unable to create '/Users/x/repo/.git/index.lock': Permission denied"],
    ["git objects", "fatal: cannot write object file: Operation not permitted"],
    ["cp destination", "cp: /etc/foo: Permission denied"],
    ["cp macos copyfile", "cp: /x/y: Operation not permitted"],
    ["chmod", "chmod: Unable to change file mode on /x: Operation not permitted"],
    ["mkdir", "mkdir: /x: Operation not permitted"],
    ["npm mkdir", "npm ERR! Error: EACCES: permission denied, mkdir '/usr/local/lib/node_modules/x'"],
    ["node open", "Error: EPERM: operation not permitted, open '/Users/x/file'"],
    ["zsh redirect", "zsh: operation not permitted: /Users/x/out.txt"],
    ["python open", "PermissionError: [Errno 1] Operation not permitted: '/x/y'"],
    ["readonly fs", "mv: cannot move 'a' to '/x/b': Read-only file system"],
  ];
  it.each(writeDenials)("write denial: %s", (_label, text) => {
    expect(looksLikeSandboxWriteDenial(text)).toBe(true);
  });

  const networkDenials: Array<[string, string]> = [
    ["curl resolve", "curl: (6) Could not resolve host: example.com"],
    ["ssh connect", "ssh: connect to host github.com port 22: Network is unreachable"],
    ["git fetch ssh net", "ssh: connect to host x port 22: Connection refused"],
    ["node ENOTFOUND", "Error: getaddrinfo ENOTFOUND registry.npmjs.org"],
    ["node ECONNREFUSED", "Error: connect ECONNREFUSED 127.0.0.1:3128"],
    ["wget resolution", "wget: unable to resolve host address 'x' — Temporary failure in name resolution"],
    ["ping", "ping: cannot resolve x: Unknown host — ENETUNREACH"],
  ];
  it.each(networkDenials)("network denial: %s", (_label, text) => {
    expect(looksLikeSandboxNetworkDenial(text)).toBe(true);
  });

  it("ordinary business failures do not look like jail denials", () => {
    expect(looksLikeSandboxWriteDenial("error: tests failed\n1 passing, 2 failing")).toBe(false);
    expect(looksLikeSandboxNetworkDenial("compilation error in main.go:42")).toBe(false);
    expect(looksLikeSandboxWriteDenial("git: 'fetsh' is not a git command. See 'git --help'.")).toBe(false);
  });
});

// End-to-end through the agent loop: a preemptive `escalate_sandbox` reaches
// preflight unaltered (there is no stripping layer), the adjudication outcome
// decides the first attempt, and a denial tells the model how to recover.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent, type AgentDeps } from "@codepilot/agentloop/agent.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/toolkernel/types.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";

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
          input: { command: "git fetch", escalate_sandbox: true, justification: "needs host" },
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
    inputSchema: z.object({ command: z.string(), escalate_sandbox: z.boolean().optional(), justification: z.string().optional() }),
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
      const toolResults = secondCallMessages
        .flatMap((m) => m.content)
        .filter((c) => c.type === "tool_result");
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
        onPermissionRequest: async () => { promptUsed.count++; return "deny" as const; },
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

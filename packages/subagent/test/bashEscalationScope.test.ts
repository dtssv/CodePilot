// End-to-end escalation scope: a bash denial reaches the synthetic
// PermissionRequest with the concrete fence the retry would widen, so the
// approval card never claims a full jail drop when only one dimension moves.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentDeps, runAgent } from "@codepilot/agentloop/agent.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { PermissionRequest } from "@codepilot/contracts/permissions.js";
import type { SandboxDenialKind } from "@codepilot/contracts/sandbox.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";

class DenyingProvider implements ChatProvider {
  readonly name = "scripted";
  defaultModel = "m";
  smallModel = "m";
  calls: StreamChatOptions[] = [];

  constructor(private readonly scenario: { command: string }) {}

  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls.push(opts);
    if (this.calls.length === 1) {
      yield {
        kind: "tool_call",
        messageId: "m1",
        toolCall: { id: "tc1", name: "bash", input: { command: this.scenario.command } },
      } as StreamEvent;
      yield { kind: "done", finishReason: "tool_use" };
      return;
    }
    yield { kind: "text_delta", messageId: "m2", text: "done" };
    yield { kind: "done", finishReason: "stop" };
  }
}

type Scenario = {
  name: string;
  command: string;
  denialKind: SandboxDenialKind;
  target?: string;
  hosts?: string[];
  networkWidening?: "proxy-allowlist" | "host-network";
};

async function runScenario(scenario: Scenario) {
  const cwd = mkdtempSync(join(tmpdir(), "cp-esc-scope-"));
  const requests: PermissionRequest[] = [];
  const tools = new ToolRegistry();
  tools.register({
    name: "bash",
    description: "simulated bash denial",
    inputSchema: z.object({ command: z.string() }),
    permission: "execute" as const,
    async execute(_input, ctx) {
      const verdict = await ctx.evaluateSandboxEscalation?.({
        command: scenario.command,
        denialKind: scenario.denialKind,
        outputEvidence: "OS sandbox blocked the command",
        ...(scenario.target !== undefined ? { target: scenario.target } : {}),
        ...(scenario.hosts !== undefined ? { hosts: scenario.hosts } : {}),
        ...(scenario.networkWidening !== undefined ? { networkWidening: scenario.networkWidening } : {}),
      });
      return { content: JSON.stringify(verdict ?? null) };
    },
  });
  const permissions = new PermissionEngine({
    permissionMode: "ask",
    permissions: { allow: ["bash"] },
  });
  // Model the sandboxed bash shell these escalation scenarios describe; the
  // tool body is simulated, so the policy engine needs the OS-jail posture
  // wired explicitly to keep shell writes on the sandbox-escalation path.
  permissions.setSandbox(resolveSandbox({ mode: "workspace-write" }, cwd), cwd, { osEnforced: true });
  const deps: AgentDeps = {
    provider: new DenyingProvider(scenario),
    tools,
    artifacts: new ArtifactStore(join(cwd, ".codepilot", "artifacts")),
    permissions,
    redactText: redactSecrets,
    config: { model: "m", permissionMode: "ask" } as never,
    cwd,
    onPermissionRequest: async (req) => {
      requests.push(req);
      return "deny";
    },
  };
  try {
    await runAgent({ history: [], userText: "go" }, deps);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  return requests;
}

describe("sandbox escalation denial scope reaches PermissionRequest", () => {
  it("carries network hosts through the approval request", async () => {
    const requests = await runScenario({
      name: "network",
      command: "curl https://api.example.com/x",
      denialKind: "network",
      target: "api.example.com",
      hosts: ["cdn.example.com"],
    });
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.sandboxEscalation).toBe(true);
    expect(req.sandboxEscalationScope).toEqual({
      denialKind: "network",
      target: "api.example.com",
      network: true,
      hosts: ["api.example.com", "cdn.example.com"],
    });
    expect(req.reason).toContain("network access widened for api.example.com, cdn.example.com");
    expect(req.reason).toMatch(/filesystem writes stay confined/);
    expect(req.reason).not.toMatch(/WITHOUT the OS sandbox|full host access/);
  });

  it("carries a raw-network scope with target and no host list or full-host claim", async () => {
    const requests = await runScenario({
      name: "raw-network",
      command: "ping -c 1 1.1.1.1",
      denialKind: "network",
      target: "1.1.1.1",
      networkWidening: "host-network",
    });
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.sandboxEscalation).toBe(true);
    expect(req.sandboxEscalationScope).toEqual({
      denialKind: "network",
      target: "1.1.1.1",
      network: true,
    });
    expect(req.sandboxEscalationScope?.hosts).toBeUndefined();
    expect(req.sandboxEscalationScope?.fullHostAccess).toBeUndefined();
    expect(req.reason).toContain("network access widened for this one command");
    expect(req.reason).toContain("raw network/ICMP to 1.1.1.1");
    expect(req.reason).toMatch(/filesystem writes stay confined/);
    expect(req.reason).not.toMatch(/WITHOUT the OS sandbox|full host access/);
  });

  it("carries strict-read widening without claiming writes open", async () => {
    const requests = await runScenario({
      name: "read",
      command: "cat /outside/readme",
      denialKind: "read",
    });
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.sandboxEscalation).toBe(true);
    expect(req.sandboxEscalationScope).toEqual({ denialKind: "read", read: true });
    expect(req.reason).toMatch(/host reads reopened/);
    expect(req.reason).toMatch(/writes stay confined/);
    expect(req.reason).not.toMatch(/WITHOUT the OS sandbox|full host access/);
  });

  it("carries the denied write target and its directory", async () => {
    const requests = await runScenario({
      name: "write",
      command: "echo x > /outside/out.txt",
      denialKind: "write",
      target: "/outside/out.txt",
    });
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.sandboxEscalation).toBe(true);
    expect(req.sandboxEscalationScope?.denialKind).toBe("write");
    expect(req.sandboxEscalationScope?.target).toBe("/outside/out.txt");
    expect(req.sandboxEscalationScope?.paths).toEqual(expect.arrayContaining(["/outside/out.txt", "/outside"]));
    expect(req.sandboxEscalationScope?.fullHostAccess).toBeUndefined();
    expect(req.reason).toContain("/outside/out.txt");
    expect(req.reason).toMatch(/write access opened/);
    expect(req.reason).not.toMatch(/WITHOUT the OS sandbox|full host access/);
  });
});

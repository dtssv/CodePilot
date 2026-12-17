// Invalid host permission resolutions must deny fail-closed: a malformed or
// hostile answer never widens into execution or sandbox expansion, and the
// violation leaves operator-visible transcript evidence.

import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { normalizePermissionResolution } from "@codepilot/trust/permissionResolution.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { grantSandboxForMentionedRoots } from "@codepilot/sandbox/sessionBind.js";
import { runAgent } from "@codepilot/agentloop/agent.js";
import { executeLeafTool } from "@codepilot/tools/executeLeaf.js";
import { ToolRegistry, type ToolContext } from "@codepilot/toolkernel/types.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import type { Event, PermissionResolution } from "../src/types.js";
import { redactSecrets } from "@codepilot/trust/redact.js";

describe("normalizePermissionResolution", () => {
  it("passes valid string decisions through untouched", () => {
    for (const d of ["allow", "deny", "always", "always-project"] as const) {
      const a = normalizePermissionResolution(d);
      expect(a.decision).toBe(d);
      expect(a.abortTurn).toBe(false);
      expect("invalid" in a).toBe(false);
    }
  });

  it("denies invalid strings with the offending value as evidence", () => {
    for (const bad of ["alow", "", "ALLOW", "allow-always", "yes", "always_project"]) {
      const a = normalizePermissionResolution(bad);
      expect(a.decision).toBe("deny");
      expect(a.abortTurn).toBe(false);
      expect(a.invalid).toBe(bad);
    }
  });

  it("maps the abort object to a deny that ends the turn", () => {
    const a = normalizePermissionResolution({ decision: "abort" });
    expect(a.decision).toBe("deny");
    expect(a.abortTurn).toBe(true);
    expect("invalid" in a).toBe(false);
  });

  it("extracts feedback only from a deny object", () => {
    const a = normalizePermissionResolution({ decision: "deny", feedback: "use b.txt" });
    expect(a.decision).toBe("deny");
    expect(a.feedback).toBe("use b.txt");
    expect("invalid" in a).toBe(false);
  });

  it("denies garbage objects with evidence", () => {
    for (const bad of [{ decision: "allow" }, { decision: "weird" }, { feedback: "x" }, {}]) {
      const a = normalizePermissionResolution(bad);
      expect(a.decision).toBe("deny");
      expect(a.invalid).toBe(bad);
    }
  });

  it("denies non-string non-object answers with evidence", () => {
    for (const bad of [null, undefined, 42, true]) {
      const a = normalizePermissionResolution(bad);
      expect(a.decision).toBe("deny");
      expect("invalid" in a).toBe(true);
    }
  });
});

class MockProvider implements ChatProvider {
  readonly name = "mock";
  defaultModel = "mock-large";
  smallModel = "mock-small";
  responses: StreamEvent[][] = [];
  private idx = 0;
  async *stream(_opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    const i = this.idx++;
    if (i >= this.responses.length) {
      yield { kind: "text_delta", messageId: "m", text: "(done)" };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    for (const ev of this.responses[i]!) yield ev;
  }
}

function makeHarness(cwd: string, resolution: PermissionResolution) {
  const tools = new ToolRegistry();
  let executed = 0;
  tools.register({
    name: "patch",
    description: "mock write tool",
    inputSchema: z.object({ path: z.string() }),
    permission: "write" as const,
    async execute() {
      executed++;
      return { content: "patched!" };
    },
  });
  const provider = new MockProvider();
  provider.responses = [
    [
      {
        kind: "tool_call",
        messageId: "m1",
        toolCall: { type: "tool_use", id: "t1", name: "patch", input: { path: "a.txt" } },
      },
      { kind: "done", finishReason: "stop" },
    ],
    [
      { kind: "text_delta", messageId: "m2", text: "understood" },
      { kind: "done", finishReason: "stop" },
    ],
  ];
  const deps: AgentDeps = {
    provider,
    tools,
    artifacts: new ArtifactStore(join(cwd, ".codepilot", "artifacts")),
    permissions: new PermissionEngine({ permissionMode: "ask" }),
    redactText: redactSecrets,
    config: { provider: "anthropic" },
    cwd,
    maxTurns: 5,
    onPermissionRequest: (async () => resolution) as AgentDeps["onPermissionRequest"],
  };
  return { deps, provider, tools, ran: () => executed };
}

describe("invalid permission resolution end-to-end", () => {
  it("denies execution and leaves transcript evidence for a garbage string", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perminv-"));
    const { deps, ran } = makeHarness(dir, "alow" as unknown as PermissionResolution);
    const r = await runAgent({ history: [], userText: "patch a.txt" }, deps);

    expect(ran()).toBe(0);
    const results = r.events.filter((e) => e.type === "tool_result" && e.name === "patch");
    expect(results).toHaveLength(1);
    expect(results[0]!.type === "tool_result" && results[0]!.isError).toBe(true);
    const notices = r.events.filter(
      (e) => e.type === "system_notice" && e.kind === "permission_resolution_invalid",
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]!.type === "system_notice" && notices[0]!.text).toContain("alow");
    rmSync(dir, { recursive: true, force: true });
  });

  it("still executes for a valid allow string", async () => {
    const dir = mkdtempSync(join(tmpdir(), "permval-"));
    const { deps, ran } = makeHarness(dir, "allow");
    const r = await runAgent({ history: [], userText: "patch a.txt" }, deps);

    expect(ran()).toBe(1);
    const notices = r.events.filter((e) => e.type === "system_notice" && e.kind === "permission_resolution_invalid");
    expect(notices).toHaveLength(0);
    rmSync(dir, { recursive: true, force: true });
  });

  it("denies nested execution for a garbage string in executeLeafTool", async () => {
    const dir = mkdtempSync(join(tmpdir(), "permleaf-"));
    const tools = new ToolRegistry();
    let executed = 0;
    tools.register({
      name: "patch",
      description: "mock write tool",
      inputSchema: z.object({ path: z.string() }),
      permission: "write" as const,
      async execute() {
        executed++;
        return { content: "patched!" };
      },
    });
    const emitted: Event[] = [];
    const ctx = {
      cwd: dir,
      artifacts: new ArtifactStore(join(dir, ".codepilot", "artifacts")),
      emitEvent: (e: Event) => {
        emitted.push(e);
      },
    } as unknown as ToolContext;
    const result = await executeLeafTool("patch", { path: "a.txt" }, {
      tools,
      mode: "agent",
      permissions: new PermissionEngine({ permissionMode: "ask" }),
      ctx,
      onPermissionRequest: (async () => "always!" as unknown as PermissionResolution),
    });

    expect(executed).toBe(0);
    expect(result.isError).toBe(true);
    const notices = emitted.filter(
      (e) => e.type === "system_notice" && e.kind === "permission_resolution_invalid",
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]!.type === "system_notice" && notices[0]!.text).toContain("always!");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("grantSandboxForMentionedRoots resolution contract", () => {
  function makeGrantHost(cwd: string, resolution: PermissionResolution) {
    const notices: { id: string; kind: string; text: string }[] = [];
    const steered: string[] = [];
    const sandbox = resolveSandbox({ mode: "workspace-write" }, cwd);
    const host = {
      cwd,
      config: { provider: "anthropic" } as never,
      sandboxResolution: sandbox,
      _sandboxUnavailable: false,
      permissionEngine: new PermissionEngine({ permissionMode: "ask" }),
      persistentShell: null,
      hooks: {} as never,
      deliveryRoots: [] as string[],
      onPermissionRequest: (async () => resolution) as never,
      emitSystemNotice: (input: { id: string; kind: string; text: string }) => {
        notices.push(input);
      },
      steerSystem: (text: string) => {
        steered.push(text);
      },
      startPersistentShell: () => null,
      rebuildSystemPrompt: async () => undefined,
    };
    return { host, notices, steered, sandbox };
  }

  it("denies the grant and leaves evidence for a garbage resolution", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pgc-"));
    const target = mkdtempSync(join(tmpdir(), "pgc-out-"));
    const { host, notices, steered, sandbox } = makeGrantHost(
      dir,
      "always!" as unknown as PermissionResolution,
    );
    await grantSandboxForMentionedRoots(host as never, [target]);
    expect(sandbox.writableRoots).not.toContain(target);
    expect(host.deliveryRoots).not.toContain(target);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.kind).toBe("permission_resolution_invalid");
    expect(notices[0]!.text).toContain("always!");
    expect(steered).toHaveLength(0);
    rmSync(dir, { recursive: true, force: true });
  });

  it("steers feedback from a valid deny object unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pgc-"));
    const target = mkdtempSync(join(tmpdir(), "pgc-out-"));
    const { host, notices, steered, sandbox } = makeGrantHost(dir, {
      decision: "deny",
      feedback: "keep it inside the repo",
    } as unknown as PermissionResolution);
    await grantSandboxForMentionedRoots(host as never, [target]);
    expect(sandbox.writableRoots).not.toContain(target);
    expect(steered).toHaveLength(1);
    expect(steered[0]).toContain("keep it inside the repo");
    expect(notices).toHaveLength(0);
    rmSync(dir, { recursive: true, force: true });
  });
});

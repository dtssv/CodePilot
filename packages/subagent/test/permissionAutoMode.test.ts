// `auto` and `dont-ask` permission modes: a soft ask is resolved without a
// prompt (classifier adjudicates in `auto`; `dont-ask` denies), while a hard
// floor (dangerous command) still prompts.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, beforeEach, vi } from "vitest";
import { z } from "zod";

import { runAgent, type AgentDeps } from "@codepilot/agentloop/agent.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { PermissionClassifier } from "@codepilot/permissions/permissionClassifier.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { redactSecrets } from "@codepilot/trust/redact.js";

const ran: string[] = [];

/** A provider that calls bash once (first stream), then answers (second). */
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

function makeDeps(cwd: string, provider: ChatProvider, mode: "auto" | "dont-ask", extra: Partial<AgentDeps> = {}): AgentDeps {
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
      ran.push(input.command);
      return { content: `ran: ${input.command}` };
    },
  });
  return {
    provider,
    tools,
    artifacts: new ArtifactStore(join(cwd, ".codepilot", "artifacts")),
    permissions: new PermissionEngine({ permissionMode: mode }),
    redactText: redactSecrets,
    config: { model: "m", permissionMode: mode } as never,
    cwd,
    ...extra,
  };
}

let cwd: string;
beforeEach(() => {
  ran.length = 0;
  cwd = mkdtempSync(join(tmpdir(), "codepilot-autoperm-"));
  return () => rmSync(cwd, { recursive: true, force: true });
});

describe("auto permission mode", () => {
  it("runs a soft-ask call the classifier allows, without prompting", async () => {
    const classifier: PermissionClassifier = {
      classify: async () => ({ decision: "allow" }),
    };
    const onPermissionRequest = vi.fn(async () => "allow" as const);
    const r = await runAgent(
      { history: [], userText: "go" },
      makeDeps(cwd, new BashThenDone("npm test"), "auto", {
        permissionClassifier: classifier,
        onPermissionRequest,
      }),
    );
    expect(onPermissionRequest).not.toHaveBeenCalled();
    expect(ran).toEqual(["npm test"]);
    expect(r.events.some((e) => e.type === "error")).toBe(false);
  });

  it("refuses a soft-ask call the classifier denies, with the reason, no prompt", async () => {
    const classifier: PermissionClassifier = {
      classify: async () => ({
        decision: "deny",
        reason: "this publishes to a registry",
      }),
    };
    const onPermissionRequest = vi.fn(async () => "allow" as const);
    const r = await runAgent(
      { history: [], userText: "go" },
      makeDeps(cwd, new BashThenDone("npm publish"), "auto", {
        permissionClassifier: classifier,
        onPermissionRequest,
      }),
    );
    expect(onPermissionRequest).not.toHaveBeenCalled();
    expect(ran).toEqual([]); // never executed
    const toolResult = r.events.find((e): e is Extract<typeof e, { type: "tool_result" }> => e.type === "tool_result");
    expect(toolResult?.content).toContain("this publishes to a registry");
  });

  it("still prompts for a hard-floor dangerous command (classifier not consulted)", async () => {
    const classify = vi.fn(async () => ({ decision: "allow" as const }));
    const classifier: PermissionClassifier = { classify };
    const onPermissionRequest = vi.fn(async () => "deny" as const);
    await runAgent(
      { history: [], userText: "go" },
      makeDeps(cwd, new BashThenDone("rm -rf /"), "auto", {
        permissionClassifier: classifier,
        onPermissionRequest,
      }),
    );
    // Hard floor: the human was asked, not the classifier.
    expect(classify).not.toHaveBeenCalled();
    expect(onPermissionRequest).toHaveBeenCalledTimes(1);
    expect(ran).toEqual([]);
  });

  it("falls back to a prompt once the classifier's consecutive denial cap is hit", async () => {
    // Deny streak is tracked on the engine; after the cap a soft ask prompts.
    const engine = new PermissionEngine({
      permissionMode: "auto",
      permissionAuto: { maxConsecutiveDenials: 1, maxTotalDenials: 0 },
    });
    // Pre-trip the breaker.
    engine.recordClassifierVerdict(true);
    expect(engine.classifierShouldDefer()).toBe(true);

    const classify = vi.fn(async () => ({ decision: "allow" as const }));
    const onPermissionRequest = vi.fn(async () => "allow" as const);
    await runAgent(
      { history: [], userText: "go" },
      makeDeps(cwd, new BashThenDone("npm test"), "auto", {
        permissions: engine,
        permissionClassifier: { classify },
        onPermissionRequest,
      }),
    );
    expect(classify).not.toHaveBeenCalled(); // deferred to the human
    expect(onPermissionRequest).toHaveBeenCalledTimes(1);
    expect(ran).toEqual(["npm test"]);
  });
});

describe("dont-ask permission mode", () => {
  it("denies a soft ask immediately with standard feedback, and continues", async () => {
    const onPermissionRequest = vi.fn(async () => "allow" as const);
    const r = await runAgent(
      { history: [], userText: "go" },
      makeDeps(cwd, new BashThenDone("npm test"), "dont-ask", {
        onPermissionRequest,
      }),
    );
    expect(onPermissionRequest).not.toHaveBeenCalled();
    expect(ran).toEqual([]);
    const toolResult = r.events.find((e): e is Extract<typeof e, { type: "tool_result" }> => e.type === "tool_result");
    expect(toolResult?.content).toMatch(/dont-ask/i);
    // The run still ends normally (the denial does not abort the prompt).
    expect(r.finalText).toContain("done");
  });

  it("omits feedback when dontAskFeedback is false", async () => {
    const r = await runAgent(
      { history: [], userText: "go" },
      makeDeps(cwd, new BashThenDone("npm test"), "dont-ask", {
        config: {
          model: "m",
          permissionMode: "dont-ask",
          dontAskFeedback: false,
        } as never,
      }),
    );
    const toolResult = r.events.find((e): e is Extract<typeof e, { type: "tool_result" }> => e.type === "tool_result");
    expect(toolResult?.content).toBe("permission denied for tool bash");
  });
});

describe("deny & stop (abort) resolution", () => {
  it("records the denial and ends the prompt without a further model turn", async () => {
    const provider = new BashThenDone("npm test");
    const onPermissionRequest = vi.fn(async () => ({
      decision: "abort" as const,
    }));
    const r = await runAgent(
      { history: [], userText: "go" },
      // Plain "ask" mode: the handler aborts the whole turn.
      makeDeps(cwd, provider, "auto" as never, {
        config: { model: "m", permissionMode: "ask" } as never,
        permissions: new PermissionEngine({ permissionMode: "ask" }),
        onPermissionRequest,
      }),
    );
    expect(onPermissionRequest).toHaveBeenCalledTimes(1);
    expect(ran).toEqual([]); // the call never ran
    // Only ONE provider stream call: the turn ended after the abort, so the
    // model was never asked to continue.
    expect(provider.calls.length).toBe(1);
    const toolResult = r.events.find((e): e is Extract<typeof e, { type: "tool_result" }> => e.type === "tool_result");
    expect(toolResult?.content).toMatch(/stopped the turn/i);
  });
});

describe("rule-scope denial reasons reach the model", () => {
  it("a deny-rule refusal names the matched rule in the tool result", async () => {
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
        ran.push(input.command);
        return { content: `ran: ${input.command}` };
      },
    });
    const r = await runAgent(
      { history: [], userText: "go" },
      {
        provider: new BashThenDone("rm -rf build"),
        tools,
        artifacts: new ArtifactStore(join(cwd, ".codepilot", "artifacts")),
        permissions: new PermissionEngine({
          permissionMode: "auto",
          permissions: { deny: ["bash(rm *)"] },
        }),
        redactText: redactSecrets,
        config: { model: "m", permissionMode: "auto" } as never,
        cwd,
      },
    );
    const toolResult = r.events.find((e): e is Extract<typeof e, { type: "tool_result" }> => e.type === "tool_result");
    expect(toolResult?.isError).toBe(true);
    expect(toolResult?.content).toContain("permission denied for tool bash");
    expect(toolResult?.content).toContain('matched deny rule "bash(rm *)"');
    expect(ran).toEqual([]);
  });

  it("a user-scope denial without feedback stays terse", async () => {
    const onPermissionRequest = vi.fn(async () => "deny" as const);
    const r = await runAgent(
      { history: [], userText: "go" },
      makeDeps(cwd, new BashThenDone("npm test"), "auto", {
        onPermissionRequest,
      }),
    );
    const toolResult = r.events.find((e): e is Extract<typeof e, { type: "tool_result" }> => e.type === "tool_result");
    expect(toolResult?.content).toBe("permission denied for tool bash");
  });
});

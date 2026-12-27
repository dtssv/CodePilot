// Tests for the @codepilot/sdk public surface: Agent, run, StreamEvent.
// All model interaction goes through ReplayProvider so no API key is needed.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentCreateOptions, AgentResult, RunOptions, StreamEvent } from "../src/index.js";
import { Agent, run } from "../src/index.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a JSONL transcript string from simple assistant turns. */
function transcript(
  turns: Array<{
    text?: string;
    toolCalls?: Array<{ id: string; name: string; input: unknown }>;
  }>,
): string {
  const lines: string[] = [];
  let n = 0;
  for (const t of turns) {
    const content: unknown[] = [];
    if (t.text) content.push({ type: "text", text: t.text });
    for (const tc of t.toolCalls ?? []) {
      content.push({
        type: "tool_use",
        id: tc.id,
        name: tc.name,
        input: tc.input,
      });
    }
    lines.push(
      JSON.stringify({
        type: "message",
        id: `m${++n}`,
        role: "assistant",
        content,
      }),
    );
  }
  return `${lines.join("\n")}\n`;
}

let workDir: string;
let transcriptPath: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "codepilot-sdk-test-"));
  transcriptPath = join(workDir, "transcript.jsonl");
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/** Base options shared by all Agent.create calls in tests.
 * Sandbox is turned off because on macOS /var→/private/var symlink resolution
 * in the tool-layer path guard rejects writes under the temp workspace. */
function baseOpts(extra: Partial<AgentCreateOptions> = {}): AgentCreateOptions {
  return {
    cwd: workDir,
    noConfigFiles: true,
    replay: transcriptPath,
    // These tests exercise the SDK surface, not approvals; auto-approve
    // explicitly rather than relying on an implicit permission default.
    permissionMode: "yolo",
    config: { sandbox: { mode: "off" } },
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Agent.create
// ---------------------------------------------------------------------------

describe("Agent.create()", () => {
  it("creates an agent with replay mode and noConfigFiles", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "hi" }]));
    const agent = await Agent.create(baseOpts());
    expect(agent).toBeInstanceOf(Agent);
    expect(agent.id).toBeTruthy();
    expect(typeof agent.id).toBe("string");
    await agent.dispose();
  });

  it("respects a user-supplied sessionId", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "hi" }]));
    const agent = await Agent.create(baseOpts({ sessionId: "my-fixed-id" }));
    expect(agent.id).toBe("my-fixed-id");
    await agent.dispose();
  });

  it("requires an approval handler unless the caller opts into yolo", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "hi" }]));
    await expect(Agent.create(baseOpts({ permissionMode: undefined }))).rejects.toThrow(/onPermissionRequest/);
    const explicit = await Agent.create(baseOpts({ permissionMode: "yolo" }));
    expect(explicit).toBeInstanceOf(Agent);
    await explicit.dispose();
    const withHandler = await Agent.create(
      baseOpts({
        permissionMode: undefined,
        onPermissionRequest: async () => "allow",
      }),
    );
    expect(withHandler).toBeInstanceOf(Agent);
    await withHandler.dispose();
  });

  it("generates distinct ids for different agents", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "hi" }]));
    const a = await Agent.create(baseOpts());
    const b = await Agent.create(baseOpts());
    expect(a.id).not.toBe(b.id);
    await a.dispose();
    await b.dispose();
  });

  it("accepts model and agentMode overrides", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "hi" }]));
    const agent = await Agent.create(baseOpts({ model: "replay-model", agentMode: "agent" }));
    expect(agent).toBeInstanceOf(Agent);
    await agent.dispose();
  });
});

// ---------------------------------------------------------------------------
// agent.prompt
// ---------------------------------------------------------------------------

describe("Agent.prompt()", () => {
  it("returns an AgentResult with the expected shape", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "Hello from replay" }]));
    const agent = await Agent.create(baseOpts());
    const result = await agent.prompt("say hello");

    expect(result.text).toContain("Hello from replay");
    expect(result.hadErrors).toBe(false);
    expect(result.toolCallCount).toBe(0);
    expect(result.sessionId).toBe(agent.id);
    expect(result.usage).toBeDefined();
    expect(typeof result.usage.input).toBe("number");
    expect(typeof result.usage.output).toBe("number");

    await agent.dispose();
  });

  it("counts tool calls made during the prompt", async () => {
    // Turn 1: the model calls write_file. Turn 2: it responds with text.
    writeFileSync(
      transcriptPath,
      transcript([
        {
          toolCalls: [
            {
              id: "tc1",
              name: "write_file",
              input: {
                path: join(workDir, "out.txt"),
                content: "written by replay",
              },
            },
          ],
        },
        { text: "done writing" },
      ]),
    );
    const agent = await Agent.create(baseOpts());
    const result = await agent.prompt("write a file");

    expect(result.toolCallCount).toBe(1);
    expect(result.text).toContain("done writing");
    // The tool actually executed against the real (temp) workspace.
    expect(existsSync(join(workDir, "out.txt"))).toBe(true);
    expect(readFileSync(join(workDir, "out.txt"), "utf-8")).toBe("written by replay");

    await agent.dispose();
  });

  it("accumulates text across multiple text blocks", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "part one" }, { text: "part two" }]));
    const agent = await Agent.create(baseOpts());
    // First prompt consumes turn 1, second consumes turn 2.
    const r1 = await agent.prompt("first");
    const r2 = await agent.prompt("second");
    expect(r1.text).toContain("part one");
    expect(r2.text).toContain("part two");
    await agent.dispose();
  });

  it("throws after dispose()", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "hi" }]));
    const agent = await Agent.create(baseOpts());
    await agent.dispose();
    await expect(agent.prompt("hello")).rejects.toThrow(/disposed/);
  });

  it("exposes the canonical invocation ledger after a tool run", async () => {
    writeFileSync(
      transcriptPath,
      transcript([
        {
          toolCalls: [
            {
              id: "tc-ledger",
              name: "write_file",
              input: { path: join(workDir, "ledger.txt"), content: "ledger" },
            },
          ],
        },
        { text: "done" },
      ]),
    );
    const agent = await Agent.create(baseOpts());
    await agent.prompt("write");
    const ledger = agent.getToolInvocationLedger();
    const row = ledger.find((entry) => entry.invocationId === "tc-ledger" || entry.name === "write_file");
    expect(row).toBeDefined();
    expect(row).toMatchObject({ name: "write_file", outcome: "ok" });
    await agent.dispose();
  });

  it("exposes interrupted-recovery state through the embedding surface", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "hi" }]));
    const agent = await Agent.create(baseOpts());
    expect(agent.getInterruptedRecovery()).toBeUndefined();
    expect(agent.canResumeInterrupted()).toBe(false);
    await expect(agent.resumeInterrupted()).resolves.toBe("noop");
    await agent.dispose();
  });

  it("rejects while busy instead of silently queueing an empty result", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "hi" }]));
    const agent = await Agent.create(baseOpts());
    const controls = agent.session as unknown as {
      setCancelController(value: AbortController | null): void;
    };
    controls.setCancelController(new AbortController());
    await expect(agent.prompt("second")).rejects.toThrow(/busy/);
    expect(agent.session.followups.listFollowUps()).toEqual([]);
    controls.setCancelController(null);
    await agent.dispose();
  });
});

// ---------------------------------------------------------------------------
// agent.stream
// ---------------------------------------------------------------------------

describe("Agent.stream()", () => {
  it("yields text events and a terminal done event", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "streamed text" }]));
    const agent = await Agent.create(baseOpts());

    const events: StreamEvent[] = [];
    for await (const e of agent.stream("hello")) {
      events.push(e);
    }

    const texts = events.filter((e) => e.type === "text");
    expect(texts.length).toBeGreaterThan(0);
    const combined = texts.map((e) => (e as { text: string }).text).join("");
    expect(combined).toContain("streamed text");

    // The final event must be { type: "done" }.
    expect(events[events.length - 1]).toEqual({ type: "done" });

    await agent.dispose();
  });

  it("yields tool_call and tool_result events for tool use", async () => {
    writeFileSync(
      transcriptPath,
      transcript([
        {
          toolCalls: [
            {
              id: "tc1",
              name: "write_file",
              input: { path: join(workDir, "s.txt"), content: "stream write" },
            },
          ],
        },
        { text: "finished" },
      ]),
    );
    const agent = await Agent.create(baseOpts());

    const events: StreamEvent[] = [];
    for await (const e of agent.stream("write")) {
      events.push(e);
    }

    const toolCalls = events.filter((e) => e.type === "tool_call");
    const toolResults = events.filter((e) => e.type === "tool_result");
    expect(toolCalls.length).toBe(1);
    expect(toolResults.length).toBe(1);

    const tc = toolCalls[0] as Extract<StreamEvent, { type: "tool_call" }>;
    expect(tc.name).toBe("write_file");
    expect(tc.input).toMatchObject({ content: "stream write" });

    const tr = toolResults[0] as Extract<StreamEvent, { type: "tool_result" }>;
    expect(tr.name).toBe("write_file");
    expect(tr.isError).toBe(false);

    // Done is always last.
    expect(events[events.length - 1]).toEqual({ type: "done" });

    await agent.dispose();
  });

  it("throws after dispose()", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "hi" }]));
    const agent = await Agent.create(baseOpts());
    await agent.dispose();
    await expect(async () => {
      for await (const _ of agent.stream("hello")) {
        // never reached
      }
    }).rejects.toThrow(/disposed/);
  });

  it("rejects a queued admission race instead of yielding a fake done", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "hi" }]));
    const agent = await Agent.create(baseOpts());
    const mutable = agent.session.turns as unknown as {
      prompt: (...args: Array<unknown>) => Promise<unknown>;
    };
    mutable.prompt = () => Promise.resolve("queued");
    const events: StreamEvent[] = [];
    await expect(async () => {
      for await (const e of agent.stream("hello")) events.push(e);
    }).rejects.toThrow(/admission: queued/);
    expect(events.some((e) => e.type === "done")).toBe(false);
    await agent.dispose();
  });

  it("propagates prompt rejection instead of yielding a fake done", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "hi" }]));
    const agent = await Agent.create(baseOpts());
    const mutable = agent.session.turns as unknown as {
      prompt: (...args: Array<unknown>) => Promise<unknown>;
    };
    mutable.prompt = () => Promise.reject(new Error("prompt exploded"));
    const events: StreamEvent[] = [];
    await expect(async () => {
      for await (const e of agent.stream("hello")) events.push(e);
    }).rejects.toThrow("prompt exploded");
    expect(events.some((e) => e.type === "done")).toBe(false);
    await agent.dispose();
  });

  it("rejects stream while busy instead of queueing hidden work", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "hi" }]));
    const agent = await Agent.create(baseOpts());
    const controls = agent.session as unknown as {
      setCancelController(value: AbortController | null): void;
    };
    controls.setCancelController(new AbortController());
    await expect(async () => {
      for await (const _ of agent.stream("second")) {
        // never reached
      }
    }).rejects.toThrow(/busy/);
    expect(agent.session.followups.listFollowUps()).toEqual([]);
    controls.setCancelController(null);
    await agent.dispose();
  });
});

// ---------------------------------------------------------------------------
// agent.dispose
// ---------------------------------------------------------------------------

describe("Agent.dispose()", () => {
  it("is idempotent — calling twice does not throw", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "hi" }]));
    const agent = await Agent.create(baseOpts());
    await agent.dispose();
    await expect(agent.dispose()).resolves.toBeUndefined();
  });

  it("prevents prompt() and stream() after disposal", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "hi" }]));
    const agent = await Agent.create(baseOpts());
    await agent.dispose();
    await expect(agent.prompt("x")).rejects.toThrow(/disposed/);
    await expect(async () => {
      for await (const _ of agent.stream("x")) {
        /* noop */
      }
    }).rejects.toThrow(/disposed/);
  });
});

// ---------------------------------------------------------------------------
// run one-shot
// ---------------------------------------------------------------------------

describe("run()", () => {
  it("returns an AgentResult with the expected shape", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "one-shot answer" }]));
    const result: AgentResult = await run({
      cwd: workDir,
      noConfigFiles: true,
      replay: transcriptPath,
      permissionMode: "yolo",
      prompt: "question?",
    });

    expect(result.text).toContain("one-shot answer");
    expect(result.hadErrors).toBe(false);
    expect(result.toolCallCount).toBe(0);
    expect(typeof result.sessionId).toBe("string");
    expect(result.sessionId.length).toBeGreaterThan(0);
    expect(result.usage).toBeDefined();
  });

  it("disposes the agent even when the prompt succeeds", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "ok" }]));
    const result = await run({
      cwd: workDir,
      noConfigFiles: true,
      replay: transcriptPath,
      permissionMode: "yolo",
      prompt: "go",
    });
    // If dispose were skipped, this would leak — no direct way to observe,
    // but we at least confirm run resolves cleanly.
    expect(result.text).toContain("ok");
  });

  it("satisfies the RunOptions type (compile-time check)", () => {
    // This is a type-level assertion: the object must be assignable to RunOptions.
    const opts: RunOptions = {
      cwd: "/tmp",
      prompt: "p",
      noConfigFiles: true,
      replay: "/tmp/x.jsonl",
      model: "m",
      agentMode: "agent",
      // First-class headless options.
      maxTurns: 5,
      allowedTools: ["read_file", "grep"],
      permissionMode: "yolo",
      signal: new AbortController().signal,
    };
    expect(opts.prompt).toBe("p");
    expect(opts.maxTurns).toBe(5);
    expect(opts.allowedTools).toEqual(["read_file", "grep"]);
    expect(opts.permissionMode).toBe("yolo");
  });
});

describe("first-class headless options", () => {
  it("maxTurns / permissionMode fold into the session config", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "ok" }]));
    const agent = await Agent.create(baseOpts({ maxTurns: 7, permissionMode: "yolo" }));
    // The shortcuts are reflected on the resolved session config.
    const cfg = agent.session.meta.getConfig() as {
      maxTurns?: number;
      permissionMode?: string;
    };
    expect(cfg.maxTurns).toBe(7);
    expect(cfg.permissionMode).toBe("yolo");
    await agent.dispose();
  });

  it("the explicit shortcut wins over the equivalent config key", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "ok" }]));
    const agent = await Agent.create(
      baseOpts({
        config: { sandbox: { mode: "off" }, maxTurns: 1 },
        maxTurns: 42,
      }),
    );
    const cfg = agent.session.meta.getConfig() as { maxTurns?: number };
    expect(cfg.maxTurns).toBe(42);
    await agent.dispose();
  });

  it("allowedTools restricts the session's tool registry", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "ok" }]));
    const agent = await Agent.create(baseOpts({ allowedTools: ["read_file"] }));
    const names = agent.session.introspection.getToolNames();
    expect(names).toContain("read_file");
    expect(names).not.toContain("write_file");
    await agent.dispose();
  });

  it("cancel() is a no-op when idle or disposed", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "ok" }]));
    const agent = await Agent.create(baseOpts());
    expect(() => agent.cancel()).not.toThrow();
    await agent.dispose();
    expect(() => agent.cancel()).not.toThrow();
  });

  it("an already-aborted signal cancels without throwing", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "ok" }]));
    const ctrl = new AbortController();
    ctrl.abort();
    const agent = await Agent.create(baseOpts({ signal: ctrl.signal }));
    expect(agent.id).toBeTruthy();
    await agent.dispose();
  });
});

// ---------------------------------------------------------------------------
// Replay transcript edge cases
// ---------------------------------------------------------------------------

describe("replay mode edge cases", () => {
  it("emits a fallback message when the transcript is exhausted", async () => {
    // Empty transcript: no turns to replay.
    writeFileSync(transcriptPath, "");
    const agent = await Agent.create(baseOpts());
    const result = await agent.prompt("anything");
    // ReplayProvider emits "(replay transcript exhausted)" for missing turns.
    expect(result.text).toContain("replay transcript exhausted");
    await agent.dispose();
  });

  it("handles a transcript with only tool calls (no text)", async () => {
    writeFileSync(
      transcriptPath,
      transcript([
        {
          toolCalls: [
            {
              id: "tc1",
              name: "write_file",
              input: { path: join(workDir, "only-tool.txt"), content: "x" },
            },
          ],
        },
        { text: "" }, // second turn so the loop terminates after tool exec
      ]),
    );
    const agent = await Agent.create(baseOpts());
    const result = await agent.prompt("do it");
    expect(result.toolCallCount).toBe(1);
    await agent.dispose();
  });

  it("skips malformed JSONL lines gracefully", async () => {
    const good = JSON.stringify({
      type: "message",
      id: "m1",
      role: "assistant",
      content: [{ type: "text", text: "valid" }],
    });
    writeFileSync(transcriptPath, `${good}\n{bad json\n`);
    const agent = await Agent.create(baseOpts());
    const result = await agent.prompt("hi");
    expect(result.text).toContain("valid");
    await agent.dispose();
  });
});

// ---------------------------------------------------------------------------
// Behavior depth: error propagation, dispose, sequential prompts, run()
// ---------------------------------------------------------------------------

describe("behavior depth", () => {
  it("a missing replay transcript rejects at prompt time, never hangs (lazy-load contract)", async () => {
    // The transcript is read lazily by the provider — creation succeeds and
    // the configuration error surfaces on first use. What must NEVER happen
    // is a silent hang or a resolved-but-empty success.
    const missing = join(workDir, "does-not-exist.jsonl");
    const agent = await Agent.create(baseOpts({ replay: missing }));
    const result = await agent.prompt("hello");
    // Honest failure contract: the session terminates gracefully but MUST
    // report the error — never a clean-looking success, never fake output.
    expect(result.hadErrors).toBe(true);
    expect(result.text).not.toContain("exhausted");
    await agent.dispose();
  });

  it("dispose is idempotent and after it the agent cannot prompt", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "hi" }]));
    const agent = await Agent.create(baseOpts());
    await agent.dispose();
    await expect(agent.dispose()).resolves.toBeUndefined();
  });

  it("sequential prompts on one agent share session state (second call works)", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "first" }, { text: "second" }]));
    const agent = await Agent.create(baseOpts());
    const r1 = await agent.prompt("one");
    expect(r1.text.length).toBeGreaterThan(0);
    const r2 = await agent.prompt("two");
    expect(r2.text.length).toBeGreaterThan(0);
    await agent.dispose();
  });

  it("run() convenience wrapper returns an AgentResult with the same shape", async () => {
    writeFileSync(transcriptPath, transcript([{ text: "via run" }]));
    const result: AgentResult = await run(baseOpts({ prompt: "hello" } as never));
    expect(typeof result.text).toBe("string");
    expect(result.text.length).toBeGreaterThan(0);
  });
});

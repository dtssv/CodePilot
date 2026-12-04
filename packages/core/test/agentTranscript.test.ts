// Regression tests for what the model actually sees between turns. The
// agent used to send every tool_use twice and lose all but the first
// tool_result of a turn on OpenAI-compatible providers, which made it
// re-run steps it had already done.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  buildLiveContext,
  buildProgressLedger,
  isTransientError,
  runAgent,
  windowEventsForProgressLedger,
  type AgentDeps,
} from "../src/agent/agent.js";
import { buildProviderMessages, compactTranscriptToProviderMessages } from "../src/agent/agent-messages.js";
import { compact } from "../src/compaction/compaction.js";
import { PermissionEngine } from "../src/permissions/permissions.js";
import { buildOpenAIMessages } from "../src/providers/openai.js";
import type { ChatProvider, ProviderMessage, StreamChatOptions, StreamEvent } from "../src/providers/types.js";
import { ArtifactStore } from "../src/tools/artifacts.js";
import { ToolRegistry } from "../src/tools/types.js";
import type { Event } from "../src/types.js";

class ScriptedProvider implements ChatProvider {
  readonly name = "scripted";
  defaultModel = "m";
  smallModel = "m";
  calls: StreamChatOptions[] = [];
  constructor(private readonly script: Array<StreamEvent[] | (() => AsyncIterable<StreamEvent>)>) {}
  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls.push(structuredClone({ ...opts, signal: undefined, onRetry: undefined }));
    const step = this.script[this.calls.length - 1];
    if (!step) {
      yield { kind: "text_delta", messageId: "x", text: "done" };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    if (typeof step === "function") {
      yield* step();
      return;
    }
    for (const ev of step) yield ev;
  }
}

function deps(provider: ChatProvider, extra: Partial<AgentDeps> = {}): { deps: AgentDeps; events: Event[]; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "agent-transcript-"));
  const tools = new ToolRegistry();
  tools.register({
    name: "echo",
    description: "echo",
    inputSchema: z.object({ x: z.string() }),
    permission: "read",
    async execute(input: { x: string }) {
      return { content: `echo:${input.x}` };
    },
  } as never);
  const events: Event[] = [];
  return {
    dir,
    events,
    deps: {
      provider,
      tools,
      artifacts: new ArtifactStore(join(dir, "artifacts")),
      permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
      config: { provider: "anthropic" },
      cwd: dir,
      maxTurns: 6,
      onEvent: (e) => {
        events.push(e);
      },
      ...extra,
    },
  };
}

const call = (id: string, x: string): StreamEvent => ({
  kind: "tool_call",
  messageId: "m",
  toolCall: { type: "tool_use", id, name: "echo", input: { x } },
});

function shape(messages: ProviderMessage[]): string[] {
  return messages.map(
    (m) =>
      `${m.role}:${m.content
        .map((b) => (b.type === "text" ? "text" : b.type === "tool_use" ? `use(${b.id})` : b.type === "tool_result" ? `result(${b.toolCallId})` : b.type))
        .join(",")}`,
  );
}

describe("provider transcript", () => {
  it("sends each tool_use once and every tool_result of a parallel turn", async () => {
    const provider = new ScriptedProvider([
      [{ kind: "text_delta", messageId: "m", text: "looking" }, call("t1", "a"), call("t2", "b"), { kind: "done", finishReason: "tool_use" }],
    ]);
    const { deps: d, dir } = deps(provider);
    await runAgent({ history: [], userText: "go" }, d);
    expect(shape(provider.calls[1]!.messages)).toEqual([
      "user:text",
      "assistant:text,use(t1),use(t2)",
      "user:result(t1),result(t2)",
    ]);
    const results = provider.calls[1]!.messages[2]!.content;
    expect(results.map((b) => (b.type === "tool_result" ? b.content : ""))).toEqual(["echo:a", "echo:b"]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("aborts a turn whose text degenerates into a repetition loop", async () => {
    // Stream a clause over and over (the "I call X, I execute X …" collapse).
    // Emits many deltas then a final text so we can tell the loop STOPPED early.
    let emitted = 0;
    const provider = new ScriptedProvider([
      async function* () {
        for (let i = 0; i < 2000; i++) {
          emitted++;
          yield { kind: "text_delta", messageId: "m", text: "I call read_file. I execute read_file. " } as StreamEvent;
        }
        yield { kind: "done", finishReason: "stop" } as StreamEvent;
      },
    ]);
    const { deps: d, events, dir } = deps(provider);
    await runAgent({ history: [], userText: "go" }, d);
    // The guard fired and surfaced an error event about the repetition loop.
    const err = events.find((e) => e.type === "error") as Extract<Event, { type: "error" }> | undefined;
    expect(err).toBeTruthy();
    expect(err!.message).toMatch(/repeating loop|degenerated/);
    // And it stopped well before draining all 2000 deltas.
    expect(emitted).toBeLessThan(2000);
    // It emitted a degeneration telemetry event for tuning / false-positive
    // spotting.
    const stopped = events.find((e) => e.type === "degeneration") as
      | Extract<Event, { type: "degeneration" }>
      | undefined;
    expect(stopped).toBeTruthy();
    expect(stopped!.action).toBe("stopped");
    expect(stopped!.repeats).toBeGreaterThanOrEqual(6);
    expect(stopped!.soFarLen).toBeGreaterThan(0);
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not abort the repetition loop when the guard is disabled", async () => {
    let emitted = 0;
    const provider = new ScriptedProvider([
      async function* () {
        for (let i = 0; i < 300; i++) {
          emitted++;
          yield { kind: "text_delta", messageId: "m", text: "I call read_file. I execute read_file. " } as StreamEvent;
        }
        yield { kind: "done", finishReason: "stop" } as StreamEvent;
      },
    ]);
    const { deps: d, events, dir } = deps(provider, {
      config: { provider: "anthropic", degeneration: { enabled: false } },
    });
    await runAgent({ history: [], userText: "go" }, d);
    // No degeneration stop; the whole stream drained.
    expect(emitted).toBe(300);
    expect(events.find((e) => e.type === "degeneration")).toBeUndefined();
    const err = events.find(
      (e) => e.type === "error" && /repeating loop|degenerated/.test((e as { message: string }).message),
    );
    expect(err).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not abort legitimately repetitive (approximately periodic) output", async () => {
    // A genuine collapse is almost PERFECTLY periodic (the model loops the
    // identical clause); legitimate repetitive output — a generated table,
    // repeated code structure — is only APPROXIMATELY periodic, with a small
    // fraction of chars varying per repeat. This streams a periodic body with
    // ~1.5% of positions perturbed: above the detector's lower default
    // periodicity but below the raised live-stream floor, so it is NOT flagged
    // where a near-1.0 loop still would be. Well past the 2 KB check trigger.
    const base = "abcdefghij0123456789".repeat(300);
    const arr = base.split("");
    let seed = 999;
    const rnd = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let i = 0; i < arr.length; i++) if (rnd() < 0.015) arr[i] = "Z";
    const body = arr.join("");
    let drained = false;
    const provider = new ScriptedProvider([
      async function* () {
        // Stream in chunks so the live guard checks run mid-stream.
        for (let i = 0; i < body.length; i += 200) {
          yield { kind: "text_delta", messageId: "m", text: body.slice(i, i + 200) } as StreamEvent;
        }
        drained = true;
        yield { kind: "done", finishReason: "stop" } as StreamEvent;
      },
    ]);
    const { deps: d, events, dir } = deps(provider);
    await runAgent({ history: [], userText: "go" }, d);
    // The whole body streamed; no degeneration stop and no error.
    expect(drained).toBe(true);
    expect(events.find((e) => e.type === "degeneration")).toBeUndefined();
    const err = events.find(
      (e) => e.type === "error" && /repeating loop|degenerated/.test((e as { message: string }).message),
    );
    expect(err).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it("omits raw streamed calls that were terminally superseded during retry regeneration", () => {
    const events: Event[] = [
      { type: "message", id: "u1", role: "user", content: [{ type: "text", text: "go" }] },
      { type: "tool_call", id: "discarded_1", name: "write_file", input: { path: "x" } },
      {
        type: "tool_invocation",
        invocationId: "discarded_1",
        name: "write_file",
        phase: "finished",
        ok: false,
        error: { code: "superseded", retryable: true, origin: "runtime" },
      },
      { type: "message", id: "u2", role: "user", content: [{ type: "text", text: "next" }] },
    ];
    const msgs = compactTranscriptToProviderMessages(events, "");
    expect(JSON.stringify(msgs)).not.toContain("discarded_1");
    expect(shape(msgs)).toEqual(["user:text,text"]);
  });

  it("answers calls that never ran so the next request stays valid", () => {
    const events: Event[] = [
      { type: "message", id: "u1", role: "user", content: [{ type: "text", text: "go" }] },
      { type: "tool_call", id: "t1", name: "echo", input: { x: "a" } },
      { type: "message", id: "a1", role: "assistant", content: [{ type: "tool_use", id: "t1", name: "echo", input: { x: "a" } }] },
      { type: "error", message: "stream died", recoverable: true },
      { type: "message", id: "u2", role: "user", content: [{ type: "text", text: "try again" }] },
    ];
    const msgs = compactTranscriptToProviderMessages(events, "");
    expect(shape(msgs)).toEqual(["user:text", "assistant:use(t1)", "user:result(t1),text"]);
    const r = msgs[2]!.content[0]!;
    expect(r.type === "tool_result" && r.isError).toBe(true);
  });

  it("the synthetic result for a tool interrupted after it started is side-effect-safe (outcome unknown)", () => {
    // A crash can land AFTER a mutating tool took effect, so when the tool had
    // actually started (a tool_started marker is present) the synthetic result
    // must mark the outcome UNKNOWN and warn against blindly re-running
    // side-effecting calls — not tell the model it simply "never ran".
    const events: Event[] = [
      { type: "message", id: "u1", role: "user", content: [{ type: "text", text: "delete the temp files" }] },
      { type: "tool_call", id: "t1", name: "bash", input: { command: "rm -rf build" } },
      { type: "message", id: "a1", role: "assistant", content: [{ type: "tool_use", id: "t1", name: "bash", input: { command: "rm -rf build" } }] },
      // The tool cleared permission and began executing...
      { type: "tool_started", toolCallId: "t1", name: "bash" },
      // ...then the process crashed: no tool_result was ever recorded.
    ];
    const msgs = compactTranscriptToProviderMessages(events, "");
    const result = msgs
      .flatMap((m) => m.content)
      .find((b): b is Extract<typeof b, { type: "tool_result" }> => b.type === "tool_result" && b.toolCallId === "t1");
    expect(result).toBeTruthy();
    expect(result!.isError).toBe(true);
    const text = String(result!.content);
    // Outcome is framed as unknown, with an explicit side-effect caution —
    // never an unconditional "re-issue".
    expect(text).toMatch(/UNKNOWN|unknown/);
    expect(text).toMatch(/side effect|verify|re-read|ask the user/i);
    expect(text).not.toMatch(/Re-issue the call only if you still need it/);
  });

  it("the synthetic result for a tool interrupted before it started says it is safe to retry", () => {
    // Killed while waiting on permission: no tool_started marker, so the call
    // never ran and could not have taken effect — the model is told it is safe
    // to re-issue, without the side-effect caution.
    const events: Event[] = [
      { type: "message", id: "u1", role: "user", content: [{ type: "text", text: "delete the temp files" }] },
      { type: "tool_call", id: "t1", name: "bash", input: { command: "rm -rf build" } },
      { type: "message", id: "a1", role: "assistant", content: [{ type: "tool_use", id: "t1", name: "bash", input: { command: "rm -rf build" } }] },
      // Crashed before the tool cleared permission: no tool_started, no result.
    ];
    const msgs = compactTranscriptToProviderMessages(events, "");
    const result = msgs
      .flatMap((m) => m.content)
      .find((b): b is Extract<typeof b, { type: "tool_result" }> => b.type === "tool_result" && b.toolCallId === "t1");
    expect(result).toBeTruthy();
    expect(result!.isError).toBe(true);
    const text = String(result!.content);
    expect(text).toMatch(/before this tool started running/);
    expect(text).toMatch(/safe to re-issue/i);
    expect(text).not.toMatch(/UNKNOWN/);
  });

  it("drops results whose call is gone (compacted away)", () => {
    const events: Event[] = [
      { type: "compaction", summary: "earlier work" },
      { type: "tool_result", toolCallId: "gone", name: "echo", content: "x" },
      { type: "message", id: "u1", role: "user", content: [{ type: "text", text: "next" }] },
    ];
    expect(shape(compactTranscriptToProviderMessages(events, ""))).toEqual(["user:text,text"]);
  });

  it("attaches prompt images to the run's own user message", () => {
    const user: Event = { type: "message", id: "u9", role: "user", content: [{ type: "text", text: "see" }] };
    const msgs = buildProviderMessages([], [user], "see", [{ mediaType: "image/png", base64: "AAA" }]);
    expect(shape(msgs)).toEqual(["user:text,image"]);
  });

  it("maps user-side tool results to OpenAI tool messages", () => {
    const out = buildOpenAIMessages(undefined, [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "echo", input: {} }, { type: "tool_use", id: "t2", name: "echo", input: {} }] },
      { role: "user", content: [{ type: "tool_result", toolCallId: "t1", content: "A" }, { type: "tool_result", toolCallId: "t2", content: "" }] },
    ]) as Array<Record<string, unknown>>;
    expect(out.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool"]);
    expect(out[2]).toMatchObject({ tool_call_id: "t1", content: "A" });
    expect(out[3]).toMatchObject({ tool_call_id: "t2", content: "(no output)" });
  });
});

describe("turn retry", () => {
  it("continues from the partial text when a stream drops mid-answer", async () => {
    // The stream produces visible text and then the connection dies. We must
    // NOT regenerate the whole turn (re-running the task); instead we keep the
    // partial text and ask the model to continue where it stopped.
    const provider = new ScriptedProvider([
      async function* () {
        yield { kind: "text_delta", messageId: "m", text: "half an ans" };
        yield { kind: "error", message: "fetch failed: ECONNRESET" };
      },
      [{ kind: "text_delta", messageId: "m2", text: "wer" }, { kind: "done", finishReason: "stop" }],
    ]);
    const { deps: d, events, dir } = deps(provider, {
      // Force the consistency check on: the resume path appends a provider-only
      // `user` nudge that is NOT in the event log, and the check must skip it
      // instead of reporting a spurious "Role mismatch".
      config: { provider: "anthropic", turnRetries: 2, consistencyCheck: "warn" },
    });
    const r = await runAgent({ history: [], userText: "q" }, d);
    // Bug guard: the provider-only resume nudge must not trip the consistency
    // check. No "diverge from the event log" error in the LIVE event stream.
    expect(
      events.some(
        (e) => e.type === "error" && /diverge from the event log/.test((e as { message?: string }).message ?? ""),
      ),
    ).toBe(false);
    // Final answer = preserved partial + continuation, not a fresh regeneration.
    expect(r.finalText).toBe("half an answer");
    const retry = events.find((e) => e.type === "retry") as Extract<Event, { type: "retry" }> | undefined;
    expect(retry).toMatchObject({ type: "retry", attempt: 1, maxAttempts: 2 });
    expect(retry!.delayMs).toBeGreaterThanOrEqual(1350);
    expect(retry!.delayMs).toBeLessThanOrEqual(1650);
    expect(retry!.reason).toMatch(/continuing from the interrupted point/);
    // The partial text is preserved as a persisted assistant message.
    expect(
      r.events.some(
        (e) => e.type === "message" && e.role === "assistant" && e.content.some((b) => b.type === "text" && b.text === "half an ans"),
      ),
    ).toBe(true);
    // No error surfaced to the user — the interrupt was transparently resumed.
    expect(r.events.some((e) => e.type === "error")).toBe(false);
    // The continuation request carried the preserved text + a resume instruction.
    const resumeCall = provider.calls[1]!;
    const roles = resumeCall.messages.map((m) => m.role);
    expect(roles).toContain("assistant"); // the partial assistant turn
    const lastUser = [...resumeCall.messages].reverse().find((m) => m.role === "user");
    expect(
      lastUser!.content.some((b) => b.type === "text" && /connection dropped mid-response/i.test(b.text)),
    ).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("uses server retry advice as the minimum turn retry delay", async () => {
    const provider = new ScriptedProvider([
      async function* () {
        yield { kind: "error", message: "OpenAI 429: rate limited", retryAfterMs: 1_700 };
      },
      [{ kind: "text_delta", messageId: "m2", text: "done" }, { kind: "done", finishReason: "stop" }],
    ]);
    const { deps: d, events } = deps(provider, {
      config: { provider: "openai", turnRetries: 2 },
    });
    const r = await runAgent({ history: [], userText: "q" }, d);
    expect(r.finalText).toBe("done");
    expect(provider.calls.length).toBe(2);
    const retry = events.find((e) => e.type === "retry") as Extract<Event, { type: "retry" }> | undefined;
    expect(retry!.delayMs).toBeGreaterThanOrEqual(1_700);
  }, 10_000);

  it("regenerates (not continues) when the stream drops before any text", async () => {
    // No visible text was produced before the drop — there is nothing to
    // continue, so we fall back to regenerating the turn.
    const provider = new ScriptedProvider([
      async function* () {
        yield { kind: "error", message: "fetch failed: ECONNRESET" };
      },
      [{ kind: "text_delta", messageId: "m", text: "full answer" }, { kind: "done", finishReason: "stop" }],
    ]);
    const { deps: d, events, dir } = deps(provider, { config: { provider: "anthropic", turnRetries: 2 } });
    const r = await runAgent({ history: [], userText: "q" }, d);
    expect(r.finalText).toBe("full answer");
    const retry = events.find((e) => e.type === "retry") as Extract<Event, { type: "retry" }> | undefined;
    expect(retry).toMatchObject({ type: "retry", attempt: 1, maxAttempts: 2 });
    // Regeneration path: reason is the raw error, not the continuation note.
    expect(retry!.reason).not.toMatch(/continuing from the interrupted point/);
    expect(r.events.some((e) => e.type === "error")).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it("seals and continues when a tool_call was already streaming at the drop", async () => {
    // An early-started call may already have had side effects: seal it and
    // continue instead of regenerating over it.
    const provider = new ScriptedProvider([
      async function* () {
        yield { kind: "text_delta", messageId: "m", text: "let me check" };
        yield call("t1", "a");
        yield { kind: "error", message: "fetch failed: ECONNRESET" };
      },
      [{ kind: "text_delta", messageId: "m", text: "done" }, { kind: "done", finishReason: "stop" }],
    ]);
    const { deps: d, events, dir } = deps(provider, { config: { provider: "anthropic", turnRetries: 2 } });
    const r = await runAgent({ history: [], userText: "q" }, d);
    expect(r.finalText).toBe("done");
    const retry = events.find((e) => e.type === "retry") as Extract<Event, { type: "retry" }> | undefined;
    expect(retry!.reason).not.toMatch(/continuing from the interrupted point/);
    // The sealed attempt's partial text is part of the final transcript.
    expect(
      r.events.some(
        (e) => e.type === "message" && e.role === "assistant" && e.content.some((b) => b.type === "text" && b.text === "let me check"),
      ),
    ).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not retry a non-transient failure", async () => {
    const provider = new ScriptedProvider([[{ kind: "error", message: "OpenAI 400: invalid request" }]]);
    const { deps: d, events, dir } = deps(provider);
    await runAgent({ history: [], userText: "q" }, d);
    expect(provider.calls.length).toBe(1);
    expect(events.some((e) => e.type === "retry")).toBe(false);
    expect(events.some((e) => e.type === "error")).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("classifies errors", () => {
    expect(isTransientError("Anthropic 529: overloaded_error")).toBe(true);
    expect(isTransientError("socket hang up")).toBe(true);
    expect(isTransientError("OpenAI 401: invalid api key")).toBe(false);
  });
});

describe("live context", () => {
  it("displayOnly images never reach the provider view; normal tool images do", () => {
    const base: Event[] = [
      { type: "message", id: "u1", role: "user", content: [{ type: "text", text: "make an image" }] },
      { type: "tool_call", id: "c1", name: "image_gen", input: { prompt: "cat" } },
    ];
    const withFlag: Event[] = [
      ...base,
      {
        type: "tool_result",
        toolCallId: "c1",
        name: "image_gen",
        content: "Image generated and saved to `generated-images/x.png`",
        images: [{ mediaType: "image/png", base64: "AAAABBBB", displayOnly: true }],
      },
    ];
    expect(JSON.stringify(compactTranscriptToProviderMessages(withFlag, ""))).not.toContain("AAAABBBB");
    const withoutFlag: Event[] = [
      ...base,
      {
        type: "tool_result",
        toolCallId: "c1",
        name: "image_gen",
        content: "Image generated and saved to `generated-images/x.png`",
        images: [{ mediaType: "image/png", base64: "AAAABBBB" }],
      },
    ];
    expect(JSON.stringify(compactTranscriptToProviderMessages(withoutFlag, ""))).toContain("AAAABBBB");
  });

  it("lists completed calls so the model does not redo them", () => {
    const ledger = buildProgressLedger([
      { type: "tool_call", id: "1", name: "read_file", input: { path: "src/a.ts" } },
      { type: "tool_result", toolCallId: "1", name: "read_file", content: "x" },
      { type: "tool_call", id: "2", name: "bash", input: { command: "npm test" } },
      { type: "tool_result", toolCallId: "2", name: "bash", content: "fail", isError: true },
      { type: "tool_call", id: "3", name: "read_file", input: { path: "src/a.ts" } },
      { type: "tool_result", toolCallId: "3", name: "read_file", content: "x" },
    ]);
    expect(ledger).toContain("recent turns");
    expect(ledger).toContain("- bash npm test — failed");
    expect(ledger).toContain("- read_file src/a.ts — ok (×2)");
  });

  it("keeps prior-turn calls in the live ledger so follow-ups see them", () => {
    const user = (id: string, text: string): Event => ({
      type: "message",
      id,
      role: "user",
      content: [{ type: "text", text }],
    });
    const history: Event[] = [
      user("u1", "investigate rewind"),
      { type: "tool_call", id: "1", name: "grep", input: { pattern: "rewindConversation" } },
      { type: "tool_result", toolCallId: "1", name: "grep", content: "hits" },
      user("u2", "why did it re-run tools?"),
    ];
    const produced: Event[] = [];
    const all = [...history, ...produced];
    const windowed = windowEventsForProgressLedger(all, 3);
    expect(windowed.some((e) => e.type === "tool_call" && e.name === "grep")).toBe(true);
    const live = buildLiveContext(all, produced);
    expect(live).toContain("grep");
    expect(live).toContain("rewindConversation");
  });

  it("drops tool calls older than the ledger user-turn window", () => {
    const user = (id: string, text: string): Event => ({
      type: "message",
      id,
      role: "user",
      content: [{ type: "text", text }],
    });
    const events: Event[] = [
      user("u0", "ancient"),
      { type: "tool_call", id: "old", name: "bash", input: { command: "echo ancient" } },
      { type: "tool_result", toolCallId: "old", name: "bash", content: "ok" },
      user("u1", "one"),
      user("u2", "two"),
      user("u3", "three"),
      { type: "tool_call", id: "new", name: "read_file", input: { path: "a.ts" } },
      { type: "tool_result", toolCallId: "new", name: "read_file", content: "x" },
    ];
    const windowed = windowEventsForProgressLedger(events, 3);
    expect(windowed.some((e) => e.type === "tool_call" && e.id === "old")).toBe(false);
    expect(windowed.some((e) => e.type === "tool_call" && e.id === "new")).toBe(true);
  });

  it("sends the current plan, not the one frozen at prompt start", async () => {
    const provider = new ScriptedProvider([
      [call("t1", "a"), { kind: "done", finishReason: "tool_use" }],
    ]);
    const { deps: d, dir } = deps(provider, {
      systemPrompt: {
        staticPrefix: "S",
        dynamicSuffix: "<env/>",
        stableContext: "<env/>",
        volatileSuffix: "<plan>\n(stale)\n</plan>",
        full: "",
      },
    });
    const history: Event[] = [{ type: "plan", steps: [{ id: "s1", title: "read code", status: "completed" }] }];
    await runAgent({ history, userText: "go" }, d);
    // Runtime context is its own system message (placed before the user turn).
    const sent = provider.calls[1]!.messages;
    const note = sent
      .flatMap((m) => m.content)
      .map((b) => (b.type === "text" ? b.text : b.type === "tool_result" ? b.content : ""))
      .join("");
    expect(note).not.toContain("(stale)");
    expect(note).toContain("[x] s1 — read code");
    expect(note).toContain("- echo — ok");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("doom-loop read cache", () => {
  it("re-reads a file for real after it was edited", async () => {
    const { DoomLoopDetector } = await import("../src/agent/doomLoop.js");
    const d = new DoomLoopDetector();
    d.check("read_file", { path: "a.ts" });
    d.recordResult("read_file", { path: "a.ts" }, { content: "old" });
    expect(d.cachedResult("read_file", { path: "a.ts" })?.content).toBe("old");
    d.noteMutation();
    expect(d.cachedResult("read_file", { path: "a.ts" })).toBeUndefined();
    expect(d.peekCount("read_file", { path: "a.ts" })).toBe(0);
  });
});

describe("pseudo tool-call in reply text", () => {
  it("flags markup tool calls and ignores ordinary prose", async () => {
    const { looksLikePseudoToolCall } = await import("../src/agent/agent.js");
    // Invocation markup the model sometimes prints instead of calling a tool.
    expect(looksLikePseudoToolCall("<tool_call>read_file<arg_key>path</arg_key></tool_call>")).toBe(true);
    expect(looksLikePseudoToolCall('<function_calls><invoke name="bash"></invoke></function_calls>')).toBe(true);
    expect(looksLikePseudoToolCall('<parameter name="path">a.ts</parameter>')).toBe(true);
    // Ordinary prose / code that merely mentions the words is NOT flagged.
    expect(looksLikePseudoToolCall("I'll use read_file to open the tool_call handler.")).toBe(false);
    expect(looksLikePseudoToolCall("The function_calls array holds pending work.")).toBe(false);
    expect(looksLikePseudoToolCall("")).toBe(false);
  });

  it("nudges the model back to the structured channel, then yields a real call", async () => {
    // Turn 1: the model writes a tool call as text markup — nothing executes.
    // Turn 2 (after the nudge): it makes a REAL tool call and finishes.
    const provider = new ScriptedProvider([
      [
        { kind: "text_delta", messageId: "m", text: "<tool_call>echo<arg_key>x</arg_key>hi</tool_call>" },
        { kind: "done", finishReason: "stop" },
      ],
      [call("t1", "a"), { kind: "done", finishReason: "tool_use" }],
    ]);
    const { deps: d, events, dir } = deps(provider);
    await runAgent({ history: [], userText: "go" }, d);
    // The model was re-engaged: a second request was made (the nudge resumed
    // the turn rather than ending it on the markup).
    expect(provider.calls.length).toBeGreaterThanOrEqual(2);
    // The corrective instruction reached the model on that follow-up request.
    const second = JSON.stringify(provider.calls[1]!.messages);
    expect(second).toMatch(/structured tool-calling channel|NOT executed/);
    // And the real tool ran, producing a tool_result in the transcript.
    expect(
      events.some((e) => e.type === "tool_result" && e.content === "echo:a"),
    ).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("stops nudging after the bounded number of attempts", async () => {
    // The model keeps writing markup every turn. The guard must not loop
    // forever — after the cap it yields the turn to the user.
    const markup: StreamEvent[] = [
      { kind: "text_delta", messageId: "m", text: "<invoke name=\"echo\"><parameter name=\"x\">a</parameter></invoke>" },
      { kind: "done", finishReason: "stop" },
    ];
    const provider = new ScriptedProvider([markup, markup, markup, markup, markup]);
    const { deps: d, dir } = deps(provider);
    await runAgent({ history: [], userText: "go" }, d);
    // 1 initial + at most MAX_PSEUDO_TOOL_RESUMES (2) nudges = 3 requests.
    expect(provider.calls.length).toBeLessThanOrEqual(3);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("compaction", () => {
  it("keeps the latest plan when the turn that wrote it is summarised away", async () => {
    const events: Event[] = [{ type: "plan", steps: [{ id: "p", title: "step", status: "in_progress" }] }];
    const words = (i: number): string => Array.from({ length: 60 }, (_, j) => `word${i}x${j}`).join(" ");
    for (let i = 0; i < 12; i++) {
      events.push({ type: "message", id: `u${i}`, role: "user", content: [{ type: "text", text: words(i) }] });
      events.push({ type: "message", id: `a${i}`, role: "assistant", content: [{ type: "text", text: words(i + 100) }] });
    }
    const summariser: ChatProvider = {
      name: "s",
      defaultModel: "s",
      smallModel: "s",
      async *stream() {
        yield { kind: "text_delta", messageId: "s", text: "SUMMARY\n\n## Goals\n- x\n\n## Concepts\n- (none)\n\n## Key files\n- (none)\n\n## Errors\n- (none)\n\n## Done\n- (none)\n\n## Pending\n- (none)\n\n## Current\n- (none)\n\n## Up next\n- (none)\n\n## Critical\n- (none)" };
        yield { kind: "done", finishReason: "stop" };
      },
    };
    const r = await compact(events, { contextWindow: 100, summariser });
    expect(r.events[0]?.type).toBe("compaction");
    const head = r.events[0];
    expect(head && head.type === "compaction" ? head.summary : "").toMatch(/SUMMARY/);
    expect(r.events.some((e) => e.type === "plan")).toBe(true);
  });
});

describe("tool scheduler discard and truncated batch rejection", () => {
  it("seals an early-started tool on a transient stream failure instead of aborting and re-running it", async () => {
    const signals: AbortSignal[] = [];
    const executed: string[] = [];
    const provider = new ScriptedProvider([
      [
        { kind: "tool_call", toolCall: { type: "tool_use", id: "t1", name: "slow_write", input: { x: "first" } } },
        { kind: "error", message: "fetch failed: ECONNRESET" },
      ],
      [
        { kind: "tool_call", toolCall: { type: "tool_use", id: "t2", name: "slow_write", input: { x: "second" } } },
        { kind: "done", finishReason: "tool_use" },
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "all done" },
        { kind: "done", finishReason: "stop" },
      ],
    ]);
    const { deps: d, events, dir } = deps(provider, {
      config: { provider: "anthropic", turnRetries: 2 },
    });
    d.tools.register({
      name: "slow_write",
      description: "exclusive write that observes abort",
      permission: "write",
      inputSchema: z.object({ x: z.string() }),
      async execute(input, ctx) {
        executed.push(input.x);
        if (ctx.signal) signals.push(ctx.signal);
        if (input.x === "first") {
          await new Promise<void>((resolve) => {
            if (ctx.signal?.aborted) {
              resolve();
              return;
            }
            ctx.signal?.addEventListener("abort", () => resolve(), { once: true });
            setTimeout(resolve, 200);
          });
        }
        return { content: `ran:${input.x}` };
      },
    });
    await runAgent({ history: [], userText: "go" }, d);
    expect(signals.length).toBeGreaterThanOrEqual(2);
    expect(signals[0]!.aborted).toBe(false);
    expect(signals[1]!.aborted).toBe(false);
    expect(executed).toEqual(["first", "second"]);
    expect(events.some((e) => e.type === "tool_result" && e.content === "ran:second")).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("an unparsed call does not head-of-line block a later parallel-safe call", async () => {
    let doneEmitted = false;
    let validStartedBeforeDone = false;
    const provider = new ScriptedProvider([
      async function* () {
        yield {
          kind: "tool_call",
          messageId: "m",
          toolCall: { type: "tool_use", id: "bad", name: "echo", input: { __raw: "{\"x\":" } },
        };
        yield call("good", "ok");
        await new Promise((r) => setTimeout(r, 20));
        doneEmitted = true;
        yield { kind: "done", finishReason: "tool_use" };
      },
      [
        { kind: "text_delta", messageId: "m2", text: "done" },
        { kind: "done", finishReason: "stop" },
      ],
    ]);
    const { deps: d, dir } = deps(provider);
    d.tools.register({
      name: "echo",
      description: "echo",
      inputSchema: z.object({ x: z.string() }),
      permission: "read",
      async execute(input: { x: string }) {
        if (input.x === "ok" && !doneEmitted) validStartedBeforeDone = true;
        return { content: `echo:${input.x}` };
      },
    } as never);

    await runAgent({ history: [], userText: "go" }, d);
    expect(validStartedBeforeDone).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("rejects every tool call in a max_tokens truncated batch", async () => {
    const provider = new ScriptedProvider([
      [
        { kind: "tool_call", toolCall: { type: "tool_use", id: "c1", name: "echo", input: { x: "ok" } } },
        { kind: "tool_call", toolCall: { type: "tool_use", id: "c2", name: "echo", input: { __raw: "{\"x\":" } } },
        { kind: "done", finishReason: "max_tokens" },
      ],
      [
        { kind: "text_delta", messageId: "m2", text: "recovered" },
        { kind: "done", finishReason: "stop" },
      ],
    ]);
    const { deps: d, events, dir } = deps(provider);
    await runAgent({ history: [], userText: "go" }, d);
    const results = events.filter((e) => e.type === "tool_result");
    expect(results).toHaveLength(2);
    const c1 = results.find((r) => r.type === "tool_result" && r.toolCallId === "c1");
    const c2 = results.find((r) => r.type === "tool_result" && r.toolCallId === "c2");
    // The complete call that had already started keeps its real result; only
    // the unparsed call is rejected.
    expect(c1?.type === "tool_result" && c1.isError).toBe(false);
    expect(c2?.type === "tool_result" && c2.isError).toBe(true);
    expect(c2?.type === "tool_result" && /output-token limit/i.test(c2.content)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });
});

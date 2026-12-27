import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "../src/session.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";

function hangingThenAnsweringProvider() {
  let calls = 0;
  let resolveStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  const provider: ChatProvider = {
    name: "mock",
    defaultModel: "mock",
    smallModel: "mock",
    async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
      calls += 1;
      if (calls === 1) {
        resolveStarted();
        yield {
          kind: "text_delta",
          messageId: "m1",
          text: "partial-before-interrupt",
        };
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          opts.signal?.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
        throw Object.assign(new Error("This operation was aborted"), {
          name: "AbortError",
        });
      }
      const lastUser = [...opts.messages].reverse().find((m) => m.role === "user");
      const userText =
        lastUser?.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join(" ") ?? "";
      yield {
        kind: "text_delta",
        messageId: "m2",
        text: `answer-to:${userText.slice(0, 60)}`,
      };
      yield { kind: "done", finishReason: "stop" };
    },
  };
  return { provider, started, calls: () => calls };
}

describe("interrupt steer", () => {
  let dir: string;
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("cuts the in-flight stream and answers the correction inside the same run", async () => {
    const { provider, started, calls } = hangingThenAnsweringProvider();
    dir = mkdtempSync(join(tmpdir(), "intsteer-"));
    session = new Session(`test_int_${Date.now()}`, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
      } as never,
      model: "mock-model",
      provider,
      pluginRuntimes: false,
    });
    await session.lifecycle.init();

    const run = session.turns.prompt("original question");
    await started;
    // The stream is mid-flight; an interrupt steer must cut it now, not queue
    // behind the current step like a plain steer would.
    const delivery = await new Promise<string>((resolve) => {
      void session!.turns
        .prompt("actually, do this instead", undefined, undefined, {
          delivery: "interrupt",
          onAccepted: (d) => resolve(d),
        })
        .catch(() => resolve("error"));
    });
    expect(delivery).toBe("steered");
    await run;
    // The interrupted stream is re-entered: a second provider call answers the
    // correction, and the run is NOT cancelled — it completes normally.
    expect(calls()).toBeGreaterThanOrEqual(2);
    const texts = session.events
      .filter((e) => e.type === "message" && e.role === "assistant")
      .map((e) => JSON.stringify(e))
      .join("\n");
    expect(texts).toContain("answer-to:");
    expect(texts).toContain("actually, do this instead");
  });

  it("plain steer still waits for the step instead of cutting the stream", async () => {
    let calls = 0;
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const provider: ChatProvider = {
      name: "mock",
      defaultModel: "mock",
      smallModel: "mock",
      async *stream(): AsyncIterable<StreamEvent> {
        calls += 1;
        if (calls === 1) {
          resolveStarted();
          await gate;
        }
        yield { kind: "text_delta", messageId: "m", text: "ok" };
        yield { kind: "done", finishReason: "stop" };
      },
    };
    dir = mkdtempSync(join(tmpdir(), "intsteer-"));
    session = new Session(`test_int_${Date.now()}q`, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
      } as never,
      model: "mock-model",
      provider,
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    const run = session.turns.prompt("original question");
    await started;
    void session.turns
      .prompt("queued correction", undefined, undefined, {
        delivery: "steer",
        onAccepted: () => undefined,
      })
      .catch(() => undefined);
    // Plain steer does not cut the stream: still only one provider call while
    // the first stream is gated.
    await new Promise((r) => setTimeout(r, 150));
    expect(calls).toBe(1);
    releaseFirst();
    await run;
  });
});

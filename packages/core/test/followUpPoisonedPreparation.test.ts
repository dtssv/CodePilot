import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "@codepilot/session/session.js";
import type { ChatProvider, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "../src/types.js";

// Upload writes are forced to fail for files named "poison*" a controllable
// number of times, so tests can exercise permanent vs transient preparation
// failure without platform-dependent permission tricks.
const poison = vi.hoisted(() => ({ failuresRemaining: 0 }));

vi.mock("@codepilot/workspace/promptFiles.js", async (importActual) => {
  const actual = await importActual<typeof import("@codepilot/workspace/promptFiles.js")>();
  return {
    ...actual,
    materializeUploads: async (cwd: string, files: Array<{ name: string; base64: string; mediaType?: string }>) => {
      if (poison.failuresRemaining > 0 && files.some((f) => f.name.includes("poison"))) {
        poison.failuresRemaining -= 1;
        throw new Error("injected write failure");
      }
      return actual.materializeUploads(cwd, files);
    },
  };
});

const instantProvider: ChatProvider = {
  name: "mock",
  defaultModel: "mock",
  smallModel: "mock",
  async *stream(): AsyncIterable<StreamEvent> {
    yield { kind: "text_delta", messageId: "m", text: "ok" };
    yield { kind: "done", finishReason: "stop" };
  },
};

function countingProvider() {
  let calls = 0;
  const provider: ChatProvider = {
    name: "mock",
    defaultModel: "mock",
    smallModel: "mock",
    async *stream(): AsyncIterable<StreamEvent> {
      calls += 1;
      yield { kind: "text_delta", messageId: "m", text: "ok" };
      yield { kind: "done", finishReason: "stop" };
    },
  };
  return { provider, calls: () => calls };
}

describe("poisoned preparation input", () => {
  let dir: string;
  let session: Session;

  afterEach(async () => {
    poison.failuresRemaining = 0;
    await session?.lifecycle.dispose().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function makeSession(provider: ChatProvider = instantProvider) {
    dir = mkdtempSync(join(tmpdir(), "poison-fu-"));
    session = new Session(`test_poison_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
      },
      model: "mock-model",
      provider,
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    return session;
  }

  function userTexts(s: Session): string[] {
    return s.history
      .getEvents()
      .filter((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.role === "user")
      .map((e) =>
        e.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join(""),
      );
  }

  function errorMessages(s: Session): string[] {
    return s.history
      .getEvents()
      .filter((e): e is Extract<Event, { type: "error" }> => e.type === "error")
      .map((e) => e.message);
  }

  it("a permanently failing queued input is consumed after its retry instead of starving the FIFO", async () => {
    const harness = countingProvider();
    const s = await makeSession(harness.provider);
    const internals = s as unknown as {
      cancelController: AbortController | null;
      setCancelController(value: AbortController | null): void;
    };
    internals.setCancelController(new AbortController());
    poison.failuresRemaining = 100;

    expect(await s.turns.prompt("poison input", undefined, [{ name: "poison.txt", mediaType: "text/plain", base64: "aGVsbG8=" }], { delivery: "queue" })).toBe(
      "queued",
    );
    // The admission-time preparation failure parked the raw input with its
    // retry budget half spent.
    expect(s.followups.listFollowUps().map((x) => [x.text, x.preparationFailed === true])).toEqual([["poison input", true]]);
    expect(
      await s.turns.prompt("behind poison", undefined, undefined, {
        delivery: "queue",
      }),
    ).toBe("queued");
    expect(s.followups.listFollowUps()).toHaveLength(2);

    internals.setCancelController(null);
    await s.meta.setTitle("test");
    await (s as unknown as { drainFollowUps(): Promise<void> }).drainFollowUps();
    await new Promise((resolve) => setTimeout(resolve, 50));

    // The second preparation failure consumed the poisoned input with a
    // durable transcript error — and, critically, the queued input behind it
    // still executed. Before bounded retry it would have starved forever.
    expect(s.followups.listFollowUps()).toEqual([]);
    expect(errorMessages(s).some((m) => m.includes("input dropped after repeated preparation failure"))).toBe(true);
    expect(userTexts(s)).toEqual(["behind poison"]);
    expect(harness.calls()).toBe(1);
  });

  it("a transiently failing queued input executes on its retry", async () => {
    const harness = countingProvider();
    const s = await makeSession(harness.provider);
    const internals = s as unknown as {
      cancelController: AbortController | null;
      setCancelController(value: AbortController | null): void;
    };
    internals.setCancelController(new AbortController());
    // One injected failure: the admission-time attempt. The execution-time
    // retry succeeds, so the input must survive and run normally.
    poison.failuresRemaining = 1;

    expect(
      await s.turns.prompt(
        "flaky input",
        undefined,
        [
          {
            name: "poison-flaky.txt",
            mediaType: "text/plain",
            base64: "aGVsbG8=",
          },
        ],
        { delivery: "queue" },
      ),
    ).toBe("queued");
    expect(s.followups.listFollowUps()[0]?.preparationFailed).toBe(true);

    internals.setCancelController(null);
    await s.meta.setTitle("test");
    await (s as unknown as { drainFollowUps(): Promise<void> }).drainFollowUps();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(userTexts(s)).toEqual(["flaky input"]);
    expect(errorMessages(s)).toEqual([]);
    expect(harness.calls()).toBe(1);
    const userEvent = s.history.getEvents().find((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.role === "user");
    expect(userEvent?.files?.length).toBe(1);
  });

  it("a direct input bounded-retries once, then is consumed so the wake can proceed", async () => {
    const harness = countingProvider();
    const s = await makeSession(harness.provider);
    await s.meta.setTitle("test");
    poison.failuresRemaining = 100;

    // Idle direct input: preparation runs inside the execution path. The first
    // failure parks the input with budget remaining (unlike admission-failed
    // items, a direct input has not used any attempt yet).
    expect(
      await s.turns.prompt("direct poison", undefined, [
        {
          name: "poison-direct.txt",
          mediaType: "text/plain",
          base64: "aGVsbG8=",
        },
      ]),
    ).toBe("started");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(s.followups.listFollowUps().map((x) => [x.text, x.preparationFailed === true])).toEqual([["direct poison", true]]);
    expect(errorMessages(s).some((m) => m.includes("will retry once"))).toBe(true);
    expect(harness.calls()).toBe(0);

    expect(await s.turns.prompt("wake")).toBe("queued");
    const start = Date.now();
    while (userTexts(s).length < 1 && Date.now() - start < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    // The retry failed again, so the poisoned direct input was consumed and
    // the waking input still ran.
    expect(errorMessages(s).some((m) => m.includes("input dropped after repeated preparation failure"))).toBe(true);
    expect(userTexts(s)).toEqual(["wake"]);
    expect(s.followups.listFollowUps()).toEqual([]);
  });
});

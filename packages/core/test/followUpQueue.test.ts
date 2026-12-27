import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "@codepilot/session/session.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "../src/types.js";
import { convertUnconsumedSteeringToFollowUps, drainFollowUps } from "@codepilot/session/sessionSteer.js";
import { InboxState } from "@codepilot/session/inboxState.js";

const instantProvider: ChatProvider = {
  name: "mock",
  defaultModel: "mock",
  smallModel: "mock",
  async *stream(): AsyncIterable<StreamEvent> {
    yield { kind: "text_delta", messageId: "m", text: "ok" };
    yield { kind: "done", finishReason: "stop" };
  },
};

function abortFirstPromptProvider() {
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
      yield { kind: "text_delta", messageId: "m", text: "ok" };
      yield { kind: "done", finishReason: "stop" };
    },
  };
  return { provider, started, calls: () => calls };
}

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

describe("follow-up queue", () => {
  let dir: string;
  let session: Session;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function makeSession(provider: ChatProvider = instantProvider) {
    dir = mkdtempSync(join(tmpdir(), "fu-"));
    session = new Session(`test_fu_${Date.now()}`, {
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

  it("auto admission steers when already busy", async () => {
    const s = await makeSession();
    const events: Event[] = [];
    s.subscribe((e) => events.push(e));
    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(new AbortController());
    expect(s.turns.isBusy()).toBe(true);
    expect(await s.turns.prompt("correct course")).toBe("steered");
    expect(s.followups.listFollowUps()).toEqual([]);
    expect(events.some((e) => e.type === "followup" && e.action === "queued")).toBe(false);
    const steering = s.inbox.listSteering();
    expect(steering.map((x) => x.text)).toEqual(["correct course"]);
    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(null);
  });

  it("busy prompt admission explicitly selects the follow-up lane", async () => {
    const s = await makeSession();
    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(new AbortController());
    const accepted: string[] = [];
    expect(
      await s.turns.prompt("later", undefined, undefined, {
        delivery: "queue",
        onAccepted: (result) => accepted.push(result),
      }),
    ).toBe("queued");
    expect(accepted).toEqual(["queued"]);
    expect(s.followups.listFollowUps().map((x) => x.text)).toEqual(["later"]);
    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(null);
  });

  it("queue admission prepares hooks and uploads once while keeping raw input editable", async () => {
    const s = await makeSession();
    const internals = s as unknown as {
      cancelController: AbortController | null;
      setCancelController(value: AbortController | null): void;
      hooks: {
        runUserPromptSubmit(text: string): Promise<{
          action: "allow" | "block";
          reason?: string;
          rewrittenPrompt?: string;
          warnings: string[];
        }>;
      };
    };
    internals.setCancelController(new AbortController());
    const hookTexts: string[] = [];
    internals.hooks.runUserPromptSubmit = async (text) => {
      hookTexts.push(text);
      if (text === "raw queued")
        return {
          action: "allow",
          rewrittenPrompt: "prepared queued",
          warnings: [],
        };
      if (text === "edited queued")
        return {
          action: "allow",
          rewrittenPrompt: "edited prepared",
          warnings: [],
        };
      return { action: "allow", warnings: [] };
    };

    expect(await s.turns.prompt("raw queued", undefined, [{ name: "note.txt", mediaType: "text/plain", base64: "aGVsbG8=" }], { delivery: "queue" })).toBe(
      "queued",
    );
    const queued = s.followups.listFollowUps()[0];
    expect(queued?.text).toBe("raw queued");
    expect(queued?.prepared).toBe(true);
    expect(queued?.preparedText).toBe("prepared queued");
    const preparedPath = queued?.savedFiles?.[0]?.path;
    expect(preparedPath).toBeTruthy();
    expect(hookTexts).toEqual(["raw queued"]);

    expect(await s.followups.updateFollowUp(queued!.id, "edited queued")).toBe(true);
    expect(s.followups.listFollowUps()[0]?.prepared).toBeUndefined();
    expect(s.followups.listFollowUps()[0]?.savedFiles?.[0]?.path).toBe(preparedPath);

    internals.setCancelController(null);
    await s.meta.setTitle("test");
    await (s as unknown as { drainFollowUps(): Promise<void> }).drainFollowUps();
    expect(hookTexts).toEqual(["raw queued", "edited queued"]);
    const userEvent = s.history
      .getEvents()
      .find((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.role === "user" && e.inboxItemId === queued?.id);
    expect(
      userEvent?.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join(""),
    ).toBe("edited prepared");
    expect(userEvent?.files?.[0]?.path).toBe(preparedPath);
  });

  it("an unedited prepared queued item executes without running its hook again", async () => {
    const s = await makeSession();
    const internals = s as unknown as {
      cancelController: AbortController | null;
      setCancelController(value: AbortController | null): void;
      hooks: {
        runUserPromptSubmit(text: string): Promise<{
          action: "allow" | "block";
          reason?: string;
          rewrittenPrompt?: string;
          warnings: string[];
        }>;
      };
    };
    internals.setCancelController(new AbortController());
    let hooks = 0;
    internals.hooks.runUserPromptSubmit = async (text) => {
      if (text === "raw queued") {
        hooks += 1;
        return {
          action: "allow",
          rewrittenPrompt: "prepared queued",
          warnings: [],
        };
      }
      return { action: "allow", warnings: [] };
    };

    expect(
      await s.turns.prompt("raw queued", undefined, undefined, {
        delivery: "queue",
      }),
    ).toBe("queued");
    expect(hooks).toBe(1);
    internals.setCancelController(null);
    await s.meta.setTitle("test");
    await (s as unknown as { drainFollowUps(): Promise<void> }).drainFollowUps();
    expect(hooks).toBe(1);
    const userTexts = s.history
      .getEvents()
      .filter((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.role === "user")
      .map((e) =>
        e.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join(""),
      );
    expect(userTexts).toEqual(["prepared queued"]);
  });

  it("a blocking hook rejects queue input at admission", async () => {
    const s = await makeSession();
    const internals = s as unknown as {
      hooks: {
        runUserPromptSubmit(text: string): Promise<{
          action: "allow" | "block";
          reason?: string;
          rewrittenPrompt?: string;
          warnings: string[];
        }>;
      };
    };
    internals.hooks.runUserPromptSubmit = async (text) =>
      text === "blocked queued" ? { action: "block", reason: "policy", warnings: [] } : { action: "allow", warnings: [] };
    expect(
      await s.turns.prompt("blocked queued", undefined, undefined, {
        delivery: "queue",
      }),
    ).toBe("rejected");
    expect(s.followups.listFollowUps()).toEqual([]);
    expect(s.history.getEvents().some((e) => e.type === "message" && e.role === "user")).toBe(false);
  });

  it("busy prompt admission explicitly selects the steer lane", async () => {
    const s = await makeSession();
    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(new AbortController());
    const accepted: string[] = [];
    expect(
      await s.turns.prompt("correct course", undefined, undefined, {
        delivery: "steer",
        onAccepted: (result) => accepted.push(result),
      }),
    ).toBe("steered");
    expect(accepted).toEqual(["steered"]);
    expect(s.followups.listFollowUps()).toEqual([]);
    const steering = s.inbox.listSteering();
    expect(steering.map((x) => x.text)).toEqual(["correct course"]);
    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(null);
  });

  it("busy steer admission carries image and file attachments", async () => {
    const s = await makeSession();
    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(new AbortController());
    expect(
      await s.turns.prompt(
        "look at this",
        [{ mediaType: "image/png", base64: "aGVsbG8=" }],
        [{ name: "note.txt", mediaType: "text/plain", base64: "aGVsbG8=" }],
        { delivery: "steer" },
      ),
    ).toBe("steered");
    expect(s.followups.listFollowUps()).toEqual([]);
    const steering = s.inbox.listSteering();
    expect(steering[0]?.images).toHaveLength(1);
    expect(steering[0]?.savedFiles?.[0]?.name).toBe("note.txt");
    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(null);
  });

  it("rejects a busy steer whose file attachment cannot be materialized", async () => {
    const s = await makeSession();
    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(new AbortController());
    expect(await s.turns.prompt("look at this", undefined, [{ name: "empty.txt", mediaType: "text/plain", base64: "" }], { delivery: "steer" })).toBe(
      "rejected",
    );
    expect(s.followups.listFollowUps()).toEqual([]);
    expect(s.inbox.listSteering()).toEqual([]);
    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(null);
  });

  it("busy steer admission applies prompt-hook rewrites before entering the steer lane", async () => {
    const s = await makeSession();
    const internals = s as unknown as {
      cancelController: AbortController | null;
      setCancelController(value: AbortController | null): void;
      hooks: {
        runUserPromptSubmit(text: string): Promise<{
          action: "allow" | "block";
          reason?: string;
          rewrittenPrompt?: string;
          warnings: string[];
        }>;
      };
    };
    internals.setCancelController(new AbortController());
    internals.hooks.runUserPromptSubmit = async () => ({
      action: "allow",
      rewrittenPrompt: "rewritten correction",
      warnings: [],
    });

    expect(
      await s.turns.prompt("raw correction", undefined, undefined, {
        delivery: "steer",
      }),
    ).toBe("steered");
    expect(s.inbox.listSteering().map((x) => x.text)).toEqual(["rewritten correction"]);
    expect(s.followups.listFollowUps()).toEqual([]);
    internals.setCancelController(null);
  });

  it("busy steer admission is rejected when a prompt hook blocks the input", async () => {
    const s = await makeSession();
    const internals = s as unknown as {
      cancelController: AbortController | null;
      setCancelController(value: AbortController | null): void;
      hooks: {
        runUserPromptSubmit(text: string): Promise<{
          action: "allow" | "block";
          reason?: string;
          rewrittenPrompt?: string;
          warnings: string[];
        }>;
      };
    };
    internals.setCancelController(new AbortController());
    internals.hooks.runUserPromptSubmit = async () => ({
      action: "block",
      reason: "policy",
      warnings: [],
    });

    expect(
      await s.turns.prompt("blocked correction", undefined, undefined, {
        delivery: "steer",
      }),
    ).toBe("rejected");
    expect(s.inbox.listSteering()).toEqual([]);
    expect(s.followups.listFollowUps()).toEqual([]);
    expect(s.history.getEvents().some((e) => e.type === "error" && e.message.includes("prompt blocked by UserPromptSubmit hook"))).toBe(true);
    internals.setCancelController(null);
  });

  it("reports direct admission before execution completes", async () => {
    const s = await makeSession();
    await s.meta.setTitle("test");
    const accepted: string[] = [];
    const execution = s.turns.prompt("direct", undefined, undefined, {
      onAccepted: (result) => accepted.push(result),
    });
    expect(accepted).toEqual(["started"]);
    expect(await execution).toBe("started");
  });

  it("an idle explicit steer may lead parked next-turn input", async () => {
    const s = await makeSession();
    await s.meta.setTitle("test");
    s.followups.enqueueFollowUp({ text: "parked follow-up" });
    expect(
      await s.turns.prompt("priority correction", undefined, undefined, {
        delivery: "steer",
      }),
    ).toBe("started");
    const userTexts = () =>
      s.history
        .getEvents()
        .filter((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.role === "user")
        .map((e) =>
          e.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join(""),
        );
    const start = Date.now();
    while (userTexts().length < 2 && Date.now() - start < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const texts = userTexts();
    expect(texts.slice(0, 2)).toEqual(["priority correction", "parked follow-up"]);
  });

  it("a busy steer that becomes idle during preparation starts once as prepared input", async () => {
    const s = await makeSession();
    const internals = s as unknown as {
      cancelController: AbortController | null;
      setCancelController(value: AbortController | null): void;
      hooks: {
        runUserPromptSubmit(text: string): Promise<{
          action: "allow" | "block";
          reason?: string;
          rewrittenPrompt?: string;
          warnings: string[];
        }>;
      };
    };
    let hookCalls = 0;
    let releaseHook!: () => void;
    const hookGate = new Promise<void>((resolve) => {
      releaseHook = resolve;
    });
    internals.hooks.runUserPromptSubmit = async () => {
      hookCalls += 1;
      await hookGate;
      return {
        action: "allow",
        rewrittenPrompt: "prepared correction",
        warnings: [],
      };
    };
    internals.setCancelController(new AbortController());
    const accepted: string[] = [];
    const admission = s.turns.prompt(
      "raw correction",
      [{ mediaType: "image/png", base64: "aGVsbG8=" }],
      [{ name: "note.txt", mediaType: "text/plain", base64: "aGVsbG8=" }],
      { delivery: "steer", onAccepted: (result) => accepted.push(result) },
    );
    const start = Date.now();
    while (hookCalls === 0 && Date.now() - start < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(hookCalls).toBe(1);
    // The original turn finishes before steer admission reaches the lane.
    internals.setCancelController(null);
    releaseHook();

    expect(await admission).toBe("started");
    expect(accepted).toEqual(["started"]);
    const deadline = Date.now();
    const userEvents = () =>
      s.history
        .getEvents()
        .filter(
          (e): e is Extract<Event, { type: "message" }> =>
            e.type === "message" && e.role === "user" && e.content.some((b) => b.type === "text" && b.text === "prepared correction"),
        );
    while (userEvents().length === 0 && Date.now() - deadline < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(userEvents()).toHaveLength(1);
    expect(userEvents()[0]?.images).toHaveLength(1);
    expect(userEvents()[0]?.files).toHaveLength(1);
    expect(hookCalls).toBe(1);
    expect(s.followups.listFollowUps()).toEqual([]);
    expect(s.inbox.listSteering()).toEqual([]);
  });

  it("a steer admitted while a pre-start prompt fails closed still starts after that input is consumed", async () => {
    const s = await makeSession();
    const internals = s as unknown as {
      hooks: {
        runUserPromptSubmit(text: string): Promise<{
          action: "allow" | "block";
          reason?: string;
          rewrittenPrompt?: string;
          warnings: string[];
        }>;
      };
    };
    let originalHookStarted = false;
    let correctionHookCalls = 0;
    let releaseOriginal!: () => void;
    const originalGate = new Promise<void>((resolve) => {
      releaseOriginal = resolve;
    });
    internals.hooks.runUserPromptSubmit = async (text) => {
      if (text === "blocked original") {
        originalHookStarted = true;
        await originalGate;
        return { action: "block", reason: "policy", warnings: [] };
      }
      if (text === "correction") {
        correctionHookCalls += 1;
        return {
          action: "allow",
          rewrittenPrompt: "prepared correction",
          warnings: [],
        };
      }
      return { action: "allow", warnings: [] };
    };

    const original = s.turns.prompt("blocked original");
    const start = Date.now();
    while (!originalHookStarted && Date.now() - start < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(originalHookStarted).toBe(true);
    expect(
      await s.turns.prompt("correction", undefined, undefined, {
        delivery: "steer",
      }),
    ).toBe("steered");
    releaseOriginal();
    expect(await original).toBe("started");

    const deadline = Date.now();
    const userEvents = () =>
      s.history
        .getEvents()
        .filter(
          (e): e is Extract<Event, { type: "message" }> =>
            e.type === "message" && e.role === "user" && e.content.some((b) => b.type === "text" && b.text === "prepared correction"),
        );
    while (userEvents().length === 0 && Date.now() - deadline < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(userEvents()).toHaveLength(1);
    expect(correctionHookCalls).toBe(1);
  });

  it("unconsumed user steers convert to prepared follow-ups ahead of ordinary queued input", async () => {
    const s = await makeSession();
    s.inbox.pushSteer({
      id: "st_late",
      source: "user",
      text: "prepared correction",
      savedFiles: [{ name: "note.txt", path: "/tmp/note.txt", bytes: 5 }],
      delivery: "steer",
    });
    s.followups.enqueueFollowUp({ text: "ordinary queued" });

    expect(convertUnconsumedSteeringToFollowUps(s as never)).toBe(1);
    expect(s.followups.listFollowUps().map((x) => x.text)).toEqual(["prepared correction", "ordinary queued"]);
    expect(s.followups.listFollowUps()[0]?.prepared).toBe(true);
    expect(s.followups.listFollowUps()[0]?.savedFiles?.[0]?.name).toBe("note.txt");
    expect(s.inbox.listSteering()).toEqual([]);
  });

  it("removeFollowUp and clearFollowUps update the queue", async () => {
    const s = await makeSession();
    const a = s.followups.enqueueFollowUp({ text: "a" });
    s.followups.enqueueFollowUp({ text: "b" });
    expect(s.followups.listFollowUps()).toHaveLength(2);
    expect(await s.followups.removeFollowUp(a.id)).toBe(true);
    expect(s.followups.listFollowUps().map((x) => x.text)).toEqual(["b"]);
    s.followups.clearFollowUps();
    expect(s.followups.listFollowUps()).toEqual([]);
  });

  it("updateFollowUp edits text in place and rejects empty", async () => {
    const s = await makeSession();
    const events: Event[] = [];
    s.subscribe((e) => events.push(e));
    const a = s.followups.enqueueFollowUp({ text: "old" });
    s.followups.enqueueFollowUp({ text: "keep" });
    expect(await s.followups.updateFollowUp(a.id, "  revised message  ")).toBe(true);
    expect(s.followups.listFollowUps().map((x) => x.text)).toEqual(["revised message", "keep"]);
    expect(events.some((e) => e.type === "followup" && e.action === "updated")).toBe(true);
    expect(await s.followups.updateFollowUp(a.id, "   ")).toBe(false);
    expect(s.followups.listFollowUps().map((x) => x.text)).toEqual(["revised message", "keep"]);
    expect(await s.followups.updateFollowUp("missing", "x")).toBe(false);

    const prepared = s.followups.enqueueFollowUp({
      text: "prepared in transition",
    });
    const row = s.inbox.peekFollowUps().find((x) => x.id === prepared.id);
    if (row) {
      row.prepared = true;
      row.preparedText = "rewritten preparation";
      row.savedFiles = [{ name: "note.txt", path: "/tmp/note.txt", bytes: 5 }];
    }
    expect(await s.followups.updateFollowUp(prepared.id, "edited")).toBe(true);
    expect(row?.prepared).toBeUndefined();
    expect(row?.preparedText).toBeUndefined();
    expect(row?.savedFiles?.[0]?.name).toBe("note.txt");
  });

  it("send-now moves a prepared queued item into the steer lane without reprocessing it", async () => {
    const s = await makeSession();
    const internals = s as unknown as {
      cancelController: AbortController | null;
      setCancelController(value: AbortController | null): void;
    };
    internals.setCancelController(new AbortController());
    const item = s.followups.enqueueFollowUp({ text: "prepared correction" });
    const row = s.inbox.peekFollowUps().find((x) => x.id === item.id);
    if (row) {
      row.prepared = true;
      row.savedFiles = [{ name: "note.txt", path: "/tmp/note.txt", bytes: 5 }];
    }

    await expect(s.followups.sendFollowUpNow(item.id)).resolves.toBe("steered");
    expect(s.inbox.listSteering().map((x) => x.text)).toEqual(["prepared correction"]);
    expect(s.inbox.listSteering()[0]?.id).toBe(item.id);
    expect(s.inbox.listSteering()[0]?.savedFiles?.[0]?.name).toBe("note.txt");
    expect(s.followups.listFollowUps()).toEqual([]);
    internals.setCancelController(null);
  });

  it("rejects invalid uploads at admission before queueing or claiming them", async () => {
    const s = await makeSession();
    const badFile = [{ name: "empty.txt", mediaType: "text/plain", base64: "" }];
    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(new AbortController());
    expect(await s.turns.prompt("bad", undefined, badFile, { delivery: "queue" })).toBe("rejected");
    expect(s.followups.listFollowUps()).toEqual([]);
    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(null);

    expect(await s.turns.prompt("bad", undefined, badFile)).toBe("rejected");
    expect(s.inbox.listClaimedFollowUps()).toEqual([]);
    expect(s.history.getEvents().some((e) => e.type === "message" && e.role === "user")).toBe(false);
  });

  it("sendFollowUpNow injects into the current run without cancelling", async () => {
    const s = await makeSession();
    const ac = new AbortController();
    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(ac);
    s.followups.enqueueFollowUp({ text: "later" });
    const now = s.followups.enqueueFollowUp({ text: "correct course" });
    expect(await s.followups.sendFollowUpNow(now.id)).toBe("steered");
    expect(s.followups.listFollowUps().map((x) => x.text)).toEqual(["later"]);
    expect(ac.signal.aborted).toBe(false);
    const steered = s.inbox.listSteering();
    expect(steered.map((x) => x.text)).toEqual(["correct course"]);
  });

  it("sendFollowUpNow preserves queued attachments and the inbox identity", async () => {
    const s = await makeSession();
    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(new AbortController());
    const now = s.followups.enqueueFollowUp({
      text: "look at this",
      images: [{ mediaType: "image/png", base64: "aGVsbG8=" }],
      files: [{ name: "note.txt", mediaType: "text/plain", base64: "aGVsbG8=" }],
    });
    expect(await s.followups.sendFollowUpNow(now.id)).toBe("steered");
    expect(s.followups.listFollowUps()).toEqual([]);
    const steered = s.inbox.listSteering();
    expect(steered).toHaveLength(1);
    expect(steered[0]?.id).toBe(now.id);
    expect(steered[0]?.images).toHaveLength(1);
    expect(steered[0]?.savedFiles?.map((x) => x.name)).toEqual(["note.txt"]);
    expect(s.inbox.listClaimedFollowUps()).toEqual([]);
    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(null);
  });

  it("sendFollowUpNow rejects an invalid queued file without losing it as a permanent claim", async () => {
    const s = await makeSession();
    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(new AbortController());
    const now = s.followups.enqueueFollowUp({
      text: "bad upload",
      files: [{ name: "empty.txt", mediaType: "text/plain", base64: "" }],
    });
    expect(await s.followups.sendFollowUpNow(now.id)).toBe("rejected");
    expect(s.followups.listFollowUps()).toEqual([]);
    expect(s.inbox.listClaimedFollowUps()).toEqual([]);
    expect(s.inbox.listSteering()).toEqual([]);
    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(null);
  });

  it("consumes a queued item rejected by a blocking hook instead of retrying it forever", async () => {
    const s = await makeSession();
    const internals = s as unknown as {
      hooks: {
        runUserPromptSubmit(text: string): Promise<{
          action: "allow" | "block";
          reason?: string;
          rewrittenPrompt?: string;
          warnings: string[];
        }>;
      };
    };
    internals.hooks.runUserPromptSubmit = async () => ({
      action: "block",
      reason: "policy",
      warnings: [],
    });
    s.followups.enqueueFollowUp({ text: "blocked queued input" });
    await (s as unknown as { drainFollowUps(): Promise<void> }).drainFollowUps();
    expect(s.followups.listFollowUps()).toEqual([]);
    expect(s.inbox.listClaimedFollowUps()).toEqual([]);
    expect(s.history.getEvents().some((e) => e.type === "error" && e.message.includes("prompt blocked by UserPromptSubmit hook"))).toBe(true);
  });

  it("consumes a restored queued item whose attachment is permanently invalid", async () => {
    const s = await makeSession();
    s.followups.enqueueFollowUp({
      text: "legacy bad upload",
      files: [{ name: "empty.txt", mediaType: "text/plain", base64: "" }],
    });
    await (s as unknown as { drainFollowUps(): Promise<void> }).drainFollowUps();
    expect(s.followups.listFollowUps()).toEqual([]);
    expect(s.inbox.listClaimedFollowUps()).toEqual([]);
    expect(s.history.getEvents().some((e) => e.type === "error" && e.message.includes("invalid attachment"))).toBe(true);
  });

  it("drain requeues a claimed follow-up when prompting never persists its user event", async () => {
    const item = { id: "fu_crash", text: "do not lose me", queuedAt: 1 };
    const calls: Array<unknown> = [];
    const inbox = new InboxState();
    inbox.pushFollowUp(item);
    const host = {
      disposed: false,
      lastTurnAborted: false,
      wakeAfterCancel: false,
      inbox,
      turns: {
        isBusy: () => false,
        prompt: (...args: Array<unknown>) => {
          calls.push(args);
          return Promise.resolve("started");
        },
      },
      hasUserEventForInboxItem: () => false,
      persistInbox: () => undefined,
      nextAdmissionSeq: () => 1,
      notify: () => undefined,
    };
    await drainFollowUps(host as never);
    expect(calls[0]?.[3]).toEqual(expect.objectContaining({ inboxItemId: "fu_crash" }));
    expect(inbox.listFollowUps().map((x) => x.id)).toEqual(["fu_crash"]);
    expect(inbox.listClaimedFollowUps()).toEqual([]);
  });

  it("drain acknowledges a claimed follow-up once its user event exists", async () => {
    const item = { id: "fu_done", text: "consumed", queuedAt: 1 };
    const inbox = new InboxState();
    inbox.pushFollowUp(item);
    const host = {
      disposed: false,
      lastTurnAborted: false,
      wakeAfterCancel: false,
      inbox,
      turns: {
        isBusy: () => false,
        prompt: () => Promise.resolve("started"),
      },
      hasUserEventForInboxItem: () => true,
      persistInbox: () => undefined,
      nextAdmissionSeq: () => 1,
      notify: () => undefined,
    };
    await drainFollowUps(host as never);
    expect(inbox.listFollowUps()).toEqual([]);
    expect(inbox.listClaimedFollowUps()).toEqual([]);
  });

  it("end-to-end drain consumes the inbox item into exactly one user event", async () => {
    const s = await makeSession();
    await s.meta.setTitle("test");
    const item = s.followups.enqueueFollowUp({ text: "queued input" });
    await (s as unknown as { drainFollowUps(): Promise<void> }).drainFollowUps();
    const userEvents = (s.history.getEvents() as Event[]).filter((e) => e.type === "message" && e.role === "user" && e.inboxItemId === item.id);
    expect(userEvents).toHaveLength(1);
    expect(s.followups.listFollowUps()).toEqual([]);
    expect(s.inbox.listClaimedFollowUps()).toEqual([]);
  });

  it("user cancellation parks queued input instead of starting it", async () => {
    const harness = abortFirstPromptProvider();
    const s = await makeSession(harness.provider);
    await s.meta.setTitle("test");
    const execution = s.turns.prompt("main input");
    await harness.started;
    s.followups.enqueueFollowUp({ text: "after stop" });

    s.lifecycle.cancel();
    await execution;
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(harness.calls()).toBe(1);
    expect(s.followups.listFollowUps().map((x) => x.text)).toEqual(["after stop"]);
    const userTexts = s.history
      .getEvents()
      .filter((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.role === "user")
      .map((e) =>
        e.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join(""),
      );
    expect(userTexts).toEqual(["main input"]);
  });

  it("user cancellation stops the active follow-up drain before the next item", async () => {
    const harness = abortFirstPromptProvider();
    const s = await makeSession(harness.provider);
    await s.meta.setTitle("test");
    s.followups.enqueueFollowUp({ text: "first queued" });
    s.followups.enqueueFollowUp({ text: "second queued" });
    const drain = (s as unknown as { drainFollowUps(): Promise<void> }).drainFollowUps();
    await harness.started;

    s.lifecycle.cancel();
    await drain;
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(harness.calls()).toBe(1);
    expect(s.followups.listFollowUps().map((x) => x.text)).toEqual(["second queued"]);
    const userTexts = s.history
      .getEvents()
      .filter((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.role === "user")
      .map((e) =>
        e.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join(""),
      );
    expect(userTexts).toEqual(["first queued"]);
  });

  it("a queued item still preparing when the active turn ends is not executed raw", async () => {
    let calls = 0;
    let resolveFirstStarted!: () => void;
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      resolveFirstStarted = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const provider: ChatProvider = {
      name: "mock",
      defaultModel: "mock",
      smallModel: "mock",
      async *stream(): AsyncIterable<StreamEvent> {
        calls += 1;
        if (calls === 1) {
          resolveFirstStarted();
          await firstGate;
        }
        yield { kind: "text_delta", messageId: "m", text: "ok" };
        yield { kind: "done", finishReason: "stop" };
      },
    };
    const s = await makeSession(provider);
    await s.meta.setTitle("test");
    const internals = s as unknown as {
      hooks: {
        runUserPromptSubmit(text: string): Promise<{
          action: "allow" | "block";
          reason?: string;
          rewrittenPrompt?: string;
          warnings: string[];
        }>;
      };
    };
    let queuedHooks = 0;
    let releaseHook!: () => void;
    const hookGate = new Promise<void>((resolve) => {
      releaseHook = resolve;
    });
    internals.hooks.runUserPromptSubmit = async (text) => {
      if (text !== "raw queued") return { action: "allow", warnings: [] };
      queuedHooks += 1;
      await hookGate;
      return {
        action: "allow",
        rewrittenPrompt: "prepared queued",
        warnings: [],
      };
    };

    const execution = s.turns.prompt("main input");
    await firstStarted;
    const admission = s.turns.prompt("raw queued", undefined, undefined, {
      delivery: "queue",
    });
    const hookStart = Date.now();
    while (queuedHooks === 0 && Date.now() - hookStart < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(queuedHooks).toBe(1);

    releaseFirst();
    await execution;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
    expect(
      s.history.getEvents().some((e) => e.type === "message" && e.role === "user" && e.content.some((b) => b.type === "text" && b.text === "raw queued")),
    ).toBe(false);

    releaseHook();
    expect(await admission).toBe("queued");
    const start = Date.now();
    while (calls < 2 && Date.now() - start < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(calls).toBe(2);
    expect(queuedHooks).toBe(1);
    const userTexts = s.history
      .getEvents()
      .filter((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.role === "user")
      .map((e) =>
        e.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join(""),
      );
    expect(userTexts).toEqual(["main input", "prepared queued"]);
  });

  it("a queued item whose preparation crosses cancellation stays parked", async () => {
    const harness = abortFirstPromptProvider();
    const s = await makeSession(harness.provider);
    await s.meta.setTitle("test");
    const internals = s as unknown as {
      hooks: {
        runUserPromptSubmit(text: string): Promise<{
          action: "allow" | "block";
          reason?: string;
          rewrittenPrompt?: string;
          warnings: string[];
        }>;
      };
    };
    let queuedHooks = 0;
    let releaseHook!: () => void;
    const hookGate = new Promise<void>((resolve) => {
      releaseHook = resolve;
    });
    internals.hooks.runUserPromptSubmit = async (text) => {
      if (text !== "raw queued") return { action: "allow", warnings: [] };
      queuedHooks += 1;
      await hookGate;
      return {
        action: "allow",
        rewrittenPrompt: "prepared queued",
        warnings: [],
      };
    };

    const execution = s.turns.prompt("main input");
    await harness.started;
    const admission = s.turns.prompt("raw queued", undefined, undefined, {
      delivery: "queue",
    });
    const hookStart = Date.now();
    while (queuedHooks === 0 && Date.now() - hookStart < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(queuedHooks).toBe(1);

    s.lifecycle.cancel();
    await execution;
    releaseHook();
    expect(await admission).toBe("queued");
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(harness.calls()).toBe(1);
    expect(s.followups.listFollowUps().map((x) => [x.text, x.preparedText, x.prepared === true])).toEqual([["raw queued", "prepared queued", true]]);

    expect(await s.turns.prompt("wake")).toBe("queued");
    const start = Date.now();
    while (harness.calls() < 3 && Date.now() - start < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(harness.calls()).toBe(3);
    expect(queuedHooks).toBe(1);
  });

  it("user cancellation parks an unconsumed steer as visible prepared input", async () => {
    const harness = abortFirstPromptProvider();
    const s = await makeSession(harness.provider);
    await s.meta.setTitle("test");
    const execution = s.turns.prompt("main input");
    await harness.started;
    s.followups.enqueueFollowUp({ text: "ordinary queued" });
    expect(
      await s.turns.prompt("correction", undefined, undefined, {
        delivery: "steer",
      }),
    ).toBe("steered");

    s.lifecycle.cancel();
    await execution;
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(harness.calls()).toBe(1);
    expect(s.inbox.listSteering()).toEqual([]);
    expect(s.followups.listFollowUps().map((x) => [x.text, x.prepared === true])).toEqual([
      ["correction", true],
      ["ordinary queued", false],
    ]);

    expect(await s.turns.prompt("fresh wake")).toBe("queued");
    const userTexts = () =>
      s.history
        .getEvents()
        .filter((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.role === "user")
        .map((e) =>
          e.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join(""),
        );
    const start = Date.now();
    while ((userTexts().length < 4 || harness.calls() < 4) && Date.now() - start < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(userTexts().slice(0, 4)).toEqual(["main input", "correction", "ordinary queued", "fresh wake"]);
    expect(harness.calls()).toBe(4);
    expect(s.followups.listFollowUps()).toEqual([]);
  });

  it("fresh input admitted during cancellation cleanup wakes the queue after cleanup", async () => {
    const harness = abortFirstPromptProvider();
    const s = await makeSession(harness.provider);
    await s.meta.setTitle("test");
    const execution = s.turns.prompt("main input");
    await harness.started;
    s.followups.enqueueFollowUp({ text: "already queued" });

    s.lifecycle.cancel();
    expect(await s.turns.prompt("fresh wake")).toBe("queued");
    await execution;

    const userTexts = () =>
      s.history
        .getEvents()
        .filter((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.role === "user")
        .map((e) =>
          e.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join(""),
        );
    const start = Date.now();
    while ((userTexts().length < 3 || harness.calls() < 3) && Date.now() - start < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(userTexts().slice(0, 3)).toEqual(["main input", "already queued", "fresh wake"]);
    expect(harness.calls()).toBe(3);
    expect(s.followups.listFollowUps()).toEqual([]);
  });

  it("fresh input during cancellation of a follow-up drain wakes after that drain exits", async () => {
    let calls = 0;
    let resolveSecondStarted!: () => void;
    const secondStarted = new Promise<void>((resolve) => {
      resolveSecondStarted = resolve;
    });
    const provider: ChatProvider = {
      name: "mock",
      defaultModel: "mock",
      smallModel: "mock",
      async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
        calls += 1;
        if (calls === 2) {
          resolveSecondStarted();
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
        yield { kind: "text_delta", messageId: "m", text: "ok" };
        yield { kind: "done", finishReason: "stop" };
      },
    };
    const s = await makeSession(provider);
    await s.meta.setTitle("test");
    expect(await s.turns.prompt("main input")).toBe("started");
    s.followups.enqueueFollowUp({ text: "already queued" });
    const drain = (s as unknown as { drainFollowUps(): Promise<void> }).drainFollowUps();
    await secondStarted;

    s.lifecycle.cancel();
    expect(await s.turns.prompt("fresh wake")).toBe("queued");
    await drain;

    const userTexts = () =>
      s.history
        .getEvents()
        .filter((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.role === "user")
        .map((e) =>
          e.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join(""),
        );
    const start = Date.now();
    while ((userTexts().length < 3 || calls < 3) && Date.now() - start < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(userTexts().slice(0, 3)).toEqual(["main input", "already queued", "fresh wake"]);
    expect(calls).toBe(3);
    expect(s.followups.listFollowUps()).toEqual([]);
  });

  it("fresh input during a cancelled pre-start hook still wakes after the consumed input settles", async () => {
    const s = await makeSession();
    const internals = s as unknown as {
      hooks: {
        runUserPromptSubmit(text: string): Promise<{
          action: "allow" | "block";
          reason?: string;
          rewrittenPrompt?: string;
          warnings: string[];
        }>;
      };
    };
    let originalHookStarted = false;
    let releaseOriginal!: () => void;
    const originalGate = new Promise<void>((resolve) => {
      releaseOriginal = resolve;
    });
    internals.hooks.runUserPromptSubmit = async (text) => {
      if (text === "blocked original") {
        originalHookStarted = true;
        await originalGate;
        return { action: "block", reason: "policy", warnings: [] };
      }
      return { action: "allow", warnings: [] };
    };

    const original = s.turns.prompt("blocked original");
    const hookStart = Date.now();
    while (!originalHookStarted && Date.now() - hookStart < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(originalHookStarted).toBe(true);

    s.lifecycle.cancel();
    expect(await s.turns.prompt("fresh wake")).toBe("queued");
    releaseOriginal();
    expect(await original).toBe("started");

    const userTexts = () =>
      s.history
        .getEvents()
        .filter((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.role === "user")
        .map((e) =>
          e.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join(""),
        );
    const start = Date.now();
    while (userTexts().length === 0 && Date.now() - start < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(userTexts()).toEqual(["fresh wake"]);
    expect(s.followups.listFollowUps()).toEqual([]);
  });

  it("sendFollowUpNow leaves an admission-preparing item queued", async () => {
    const s = await makeSession();
    const internals = s as unknown as {
      cancelController: AbortController | null;
      setCancelController(value: AbortController | null): void;
      hooks: {
        runUserPromptSubmit(text: string): Promise<{
          action: "allow" | "block";
          reason?: string;
          rewrittenPrompt?: string;
          warnings: string[];
        }>;
      };
    };
    internals.setCancelController(new AbortController());
    let releaseHook!: () => void;
    const hookGate = new Promise<void>((resolve) => {
      releaseHook = resolve;
    });
    let started = false;
    internals.hooks.runUserPromptSubmit = async (text) => {
      if (text !== "preparing queued") return { action: "allow", warnings: [] };
      started = true;
      await hookGate;
      return {
        action: "allow",
        rewrittenPrompt: "prepared queued",
        warnings: [],
      };
    };

    const admission = s.turns.prompt("preparing queued", undefined, undefined, {
      delivery: "queue",
    });
    const start = Date.now();
    while (!started && Date.now() - start < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(started).toBe(true);
    const queued = s.followups.listFollowUps()[0];
    expect(queued?.preparing).toBe(true);
    expect(await s.followups.sendFollowUpNow(queued!.id)).toBe("queued");

    releaseHook();
    expect(await admission).toBe("queued");
    expect(s.followups.listFollowUps()[0]?.prepared).toBe(true);
    expect(s.followups.listFollowUps()[0]?.preparedText).toBe("prepared queued");
    expect(s.inbox.listSteering()).toEqual([]);
    internals.setCancelController(null);
  });

  it("sendFollowUpNow during cancellation cleanup leaves the item queued", async () => {
    const harness = abortFirstPromptProvider();
    const s = await makeSession(harness.provider);
    await s.meta.setTitle("test");
    const execution = s.turns.prompt("main input");
    await harness.started;
    const parked = s.followups.enqueueFollowUp({ text: "parked item" });

    s.lifecycle.cancel();
    expect(await s.followups.sendFollowUpNow(parked.id)).toBe("queued");
    await execution;
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(harness.calls()).toBe(1);
    expect(s.followups.listFollowUps().map((x) => [x.id, x.text])).toEqual([[parked.id, "parked item"]]);
    expect(s.inbox.listClaimedFollowUps()).toEqual([]);
  });

  it("rejected input during cancellation cleanup does not wake parked work", async () => {
    const harness = abortFirstPromptProvider();
    const s = await makeSession(harness.provider);
    await s.meta.setTitle("test");
    const execution = s.turns.prompt("main input");
    await harness.started;
    s.followups.enqueueFollowUp({ text: "still parked" });

    s.lifecycle.cancel();
    expect(await s.turns.prompt("bad upload", undefined, [{ name: "empty.txt", mediaType: "text/plain", base64: "" }])).toBe("rejected");
    await execution;
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(harness.calls()).toBe(1);
    expect(s.followups.listFollowUps().map((x) => x.text)).toEqual(["still parked"]);
  });

  it("a steer whose preparation crosses cancellation parks as prepared input", async () => {
    const harness = abortFirstPromptProvider();
    const s = await makeSession(harness.provider);
    await s.meta.setTitle("test");
    const internals = s as unknown as {
      hooks: {
        runUserPromptSubmit(text: string): Promise<{
          action: "allow" | "block";
          reason?: string;
          rewrittenPrompt?: string;
          warnings: string[];
        }>;
      };
    };
    let correctionHooks = 0;
    let releaseHook!: () => void;
    const hookGate = new Promise<void>((resolve) => {
      releaseHook = resolve;
    });
    const baseHook = internals.hooks.runUserPromptSubmit.bind(internals.hooks);
    internals.hooks.runUserPromptSubmit = async (text) => {
      if (text !== "raw correction") return baseHook(text);
      correctionHooks += 1;
      await hookGate;
      return {
        action: "allow",
        rewrittenPrompt: "prepared correction",
        warnings: [],
      };
    };

    const execution = s.turns.prompt("main input");
    await harness.started;
    const correction = s.turns.prompt("raw correction", undefined, undefined, {
      delivery: "steer",
    });
    const start = Date.now();
    while (correctionHooks === 0 && Date.now() - start < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(correctionHooks).toBe(1);

    s.lifecycle.cancel();
    await execution;
    releaseHook();
    expect(await correction).toBe("queued");
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(harness.calls()).toBe(1);
    expect(s.followups.listFollowUps().map((x) => [x.text, x.preparedText, x.prepared === true])).toEqual([["raw correction", "prepared correction", true]]);

    expect(await s.turns.prompt("wake")).toBe("queued");
    const userTexts = () =>
      s.history
        .getEvents()
        .filter((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.role === "user")
        .map((e) =>
          e.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join(""),
        );
    const wakeStart = Date.now();
    while (userTexts().length < 3 && Date.now() - wakeStart < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(userTexts().slice(0, 3)).toEqual(["main input", "prepared correction", "wake"]);
    expect(correctionHooks).toBe(1);
  });

  it("concurrent steer admissions reach the lane in submission order, not preparation completion order", async () => {
    const s = await makeSession();
    const internals = s as unknown as {
      cancelController: AbortController | null;
      setCancelController(value: AbortController | null): void;
      hooks: {
        runUserPromptSubmit(text: string): Promise<{
          action: "allow" | "block";
          reason?: string;
          rewrittenPrompt?: string;
          warnings: string[];
        }>;
      };
    };
    internals.setCancelController(new AbortController());
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const baseHook = internals.hooks.runUserPromptSubmit.bind(internals.hooks);
    internals.hooks.runUserPromptSubmit = async (text) => {
      if (text === "first correction") await firstGate;
      return baseHook(text);
    };

    const first = s.turns.prompt("first correction");
    const second = s.turns.prompt("second correction");
    // The second input's preparation completes first because the first is gated.
    expect(await second).toBe("steered");
    expect(s.inbox.listSteering().map((x) => x.text)).toEqual(["second correction"]);
    releaseFirst();
    expect(await first).toBe("steered");
    // Lane order follows submission order: corrections reach the model in the
    // order the user typed them even though preparation finished out of order.
    expect(s.inbox.listSteering().map((x) => x.text)).toEqual(["first correction", "second correction"]);
    const seqs = s.inbox.listSteering().map((x) => x.seq);
    expect(seqs[0]).toBeDefined();
    expect(seqs[1]!).toBeGreaterThan(seqs[0]!);
    internals.setCancelController(null);
  });

  it("a direct input cancelled during preparation parks as prepared input instead of starting an aborted turn", async () => {
    const harness = countingProvider();
    const s = await makeSession(harness.provider);
    await s.meta.setTitle("test");
    const internals = s as unknown as {
      hooks: {
        runUserPromptSubmit(text: string): Promise<{
          action: "allow" | "block";
          reason?: string;
          rewrittenPrompt?: string;
          warnings: string[];
        }>;
      };
    };
    let cancelMeHooks = 0;
    let releaseHook!: () => void;
    const hookGate = new Promise<void>((resolve) => {
      releaseHook = resolve;
    });
    let resolveEntered!: () => void;
    const hookEntered = new Promise<void>((resolve) => {
      resolveEntered = resolve;
    });
    const baseHook = internals.hooks.runUserPromptSubmit.bind(internals.hooks);
    internals.hooks.runUserPromptSubmit = async (text) => {
      if (text !== "cancel me") return baseHook(text);
      cancelMeHooks += 1;
      resolveEntered();
      await hookGate;
      return {
        action: "allow",
        rewrittenPrompt: "prepared cancel me",
        warnings: [],
      };
    };

    const execution = s.turns.prompt("cancel me");
    await hookEntered;
    s.lifecycle.cancel();
    releaseHook();
    expect(await execution).toBe("started");
    await new Promise((resolve) => setTimeout(resolve, 20));

    // The run never started: no provider call, no user event consumed into the
    // transcript. The prepared input is parked instead of lost or executed.
    expect(harness.calls()).toBe(0);
    expect(s.history.getEvents().filter((e) => e.type === "message" && e.role === "user")).toHaveLength(0);
    expect(s.followups.listFollowUps().map((x) => [x.text, x.preparedText, x.prepared === true])).toEqual([["cancel me", "prepared cancel me", true]]);

    expect(await s.turns.prompt("wake")).toBe("queued");
    const userTexts = () =>
      s.history
        .getEvents()
        .filter((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.role === "user")
        .map((e) =>
          e.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join(""),
        );
    const start = Date.now();
    while ((userTexts().length < 2 || harness.calls() < 2) && Date.now() - start < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // FIFO: the parked earlier input executes ahead of the wake, and its hook
    // did not run a second time.
    expect(userTexts().slice(0, 2)).toEqual(["prepared cancel me", "wake"]);
    expect(cancelMeHooks).toBe(1);
    expect(harness.calls()).toBe(2);
  });
});

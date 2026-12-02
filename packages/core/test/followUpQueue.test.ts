import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "../src/session/session.js";
import type { ChatProvider, StreamEvent } from "../src/providers/types.js";
import type { Event } from "../src/types.js";
import { convertUnconsumedSteeringToFollowUps, drainFollowUps } from "../src/session/session-steer.js";

const instantProvider: ChatProvider = {
  name: "mock",
  defaultModel: "mock",
  smallModel: "mock",
  async *stream(): AsyncIterable<StreamEvent> {
    yield { kind: "text_delta", messageId: "m", text: "ok" };
    yield { kind: "done", finishReason: "stop" };
  },
};

describe("follow-up queue", () => {
  let dir: string;
  let session: Session;

  afterEach(async () => {
    await session?.dispose().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function makeSession() {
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
      provider: instantProvider,
      pluginRuntimes: false,
    });
    await session.init();
    return session;
  }

  it("auto admission steers when already busy", async () => {
    const s = await makeSession();
    const events: Event[] = [];
    s.subscribe((e) => events.push(e));
    (s as unknown as { cancelController: AbortController | null }).cancelController =
      new AbortController();
    expect(s.isBusy()).toBe(true);
    expect(await s.prompt("correct course")).toBe("steered");
    expect(s.listFollowUps()).toEqual([]);
    expect(events.some((e) => e.type === "followup" && e.action === "queued")).toBe(false);
    const steering = (
      s as unknown as { steeringQueue: Array<{ text: string }> }
    ).steeringQueue;
    expect(steering.map((x) => x.text)).toEqual(["correct course"]);
    (s as unknown as { cancelController: AbortController | null }).cancelController = null;
  });


  it("busy prompt admission explicitly selects the follow-up lane", async () => {
    const s = await makeSession();
    (s as unknown as { cancelController: AbortController | null }).cancelController =
      new AbortController();
    const accepted: string[] = [];
    expect(await s.prompt("later", undefined, undefined, {
      delivery: "queue",
      onAccepted: (result) => accepted.push(result),
    })).toBe("queued");
    expect(accepted).toEqual(["queued"]);
    expect(s.listFollowUps().map((x) => x.text)).toEqual(["later"]);
    (s as unknown as { cancelController: AbortController | null }).cancelController = null;
  });

  it("busy prompt admission explicitly selects the steer lane", async () => {
    const s = await makeSession();
    (s as unknown as { cancelController: AbortController | null }).cancelController =
      new AbortController();
    const accepted: string[] = [];
    expect(await s.prompt("correct course", undefined, undefined, {
      delivery: "steer",
      onAccepted: (result) => accepted.push(result),
    })).toBe("steered");
    expect(accepted).toEqual(["steered"]);
    expect(s.listFollowUps()).toEqual([]);
    const steering = (
      s as unknown as { steeringQueue: Array<{ text: string }> }
    ).steeringQueue;
    expect(steering.map((x) => x.text)).toEqual(["correct course"]);
    (s as unknown as { cancelController: AbortController | null }).cancelController = null;
  });

  it("busy steer admission carries image and file attachments", async () => {
    const s = await makeSession();
    (s as unknown as { cancelController: AbortController | null }).cancelController =
      new AbortController();
    expect(await s.prompt(
      "look at this",
      [{ mediaType: "image/png", base64: "aGVsbG8=" }],
      [{ name: "note.txt", mediaType: "text/plain", base64: "aGVsbG8=" }],
      { delivery: "steer" },
    )).toBe("steered");
    expect(s.listFollowUps()).toEqual([]);
    const steering = (
      s as unknown as { steeringQueue: Array<{ images?: unknown[]; savedFiles?: Array<{ name: string; path: string }> }> }
    ).steeringQueue;
    expect(steering[0]?.images).toHaveLength(1);
    expect(steering[0]?.savedFiles?.[0]?.name).toBe("note.txt");
    (s as unknown as { cancelController: AbortController | null }).cancelController = null;
  });

  it("rejects a busy steer whose file attachment cannot be materialized", async () => {
    const s = await makeSession();
    (s as unknown as { cancelController: AbortController | null }).cancelController =
      new AbortController();
    expect(await s.prompt(
      "look at this",
      undefined,
      [{ name: "empty.txt", mediaType: "text/plain", base64: "" }],
      { delivery: "steer" },
    )).toBe("rejected");
    expect(s.listFollowUps()).toEqual([]);
    expect((s as unknown as { steeringQueue: unknown[] }).steeringQueue).toEqual([]);
    (s as unknown as { cancelController: AbortController | null }).cancelController = null;
  });

  it("busy steer admission applies prompt-hook rewrites before entering the steer lane", async () => {
    const s = await makeSession();
    const internals = s as unknown as {
      cancelController: AbortController | null;
      hooks: {
        runUserPromptSubmit(text: string): Promise<{
          action: "allow" | "block";
          reason?: string;
          rewrittenPrompt?: string;
          warnings: string[];
        }>;
      };
      steeringQueue: Array<{ text: string }>;
    };
    internals.cancelController = new AbortController();
    internals.hooks.runUserPromptSubmit = async () => ({
      action: "allow",
      rewrittenPrompt: "rewritten correction",
      warnings: [],
    });

    expect(await s.prompt("raw correction", undefined, undefined, { delivery: "steer" })).toBe("steered");
    expect(internals.steeringQueue.map((x) => x.text)).toEqual(["rewritten correction"]);
    expect(s.listFollowUps()).toEqual([]);
    internals.cancelController = null;
  });

  it("busy steer admission is rejected when a prompt hook blocks the input", async () => {
    const s = await makeSession();
    const internals = s as unknown as {
      cancelController: AbortController | null;
      hooks: {
        runUserPromptSubmit(text: string): Promise<{
          action: "allow" | "block";
          reason?: string;
          rewrittenPrompt?: string;
          warnings: string[];
        }>;
      };
      steeringQueue: unknown[];
    };
    internals.cancelController = new AbortController();
    internals.hooks.runUserPromptSubmit = async () => ({
      action: "block",
      reason: "policy",
      warnings: [],
    });

    expect(await s.prompt("blocked correction", undefined, undefined, { delivery: "steer" })).toBe("rejected");
    expect(internals.steeringQueue).toEqual([]);
    expect(s.listFollowUps()).toEqual([]);
    expect(s.getEvents().some(
      (e) => e.type === "error" && e.message.includes("prompt blocked by UserPromptSubmit hook"),
    )).toBe(true);
    internals.cancelController = null;
  });

  it("reports direct admission before execution completes", async () => {
    const s = await makeSession();
    await s.setTitle("test");
    const accepted: string[] = [];
    const execution = s.prompt("direct", undefined, undefined, {
      onAccepted: (result) => accepted.push(result),
    });
    expect(accepted).toEqual(["started"]);
    expect(await execution).toBe("started");
  });

  it("an idle explicit steer may lead parked next-turn input", async () => {
    const s = await makeSession();
    await s.setTitle("test");
    s.enqueueFollowUp({ text: "parked follow-up" });
    expect(await s.prompt("priority correction", undefined, undefined, { delivery: "steer" })).toBe("started");
    const userTexts = () => s.getEvents()
      .filter((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.role === "user")
      .map((e) => e.content.filter((b) => b.type === "text").map((b) => b.text).join(""));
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
      hooks: {
        runUserPromptSubmit(text: string): Promise<{
          action: "allow" | "block";
          reason?: string;
          rewrittenPrompt?: string;
          warnings: string[];
        }>;
      };
      steeringQueue: unknown[];
    };
    let hookCalls = 0;
    let releaseHook!: () => void;
    const hookGate = new Promise<void>((resolve) => {
      releaseHook = resolve;
    });
    internals.hooks.runUserPromptSubmit = async () => {
      hookCalls += 1;
      await hookGate;
      return { action: "allow", rewrittenPrompt: "prepared correction", warnings: [] };
    };
    internals.cancelController = new AbortController();
    const accepted: string[] = [];
    const admission = s.prompt(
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
    internals.cancelController = null;
    releaseHook();

    expect(await admission).toBe("started");
    expect(accepted).toEqual(["started"]);
    const deadline = Date.now();
    const userEvents = () => s.getEvents().filter(
      (e): e is Extract<Event, { type: "message" }> =>
        e.type === "message" && e.role === "user" &&
        e.content.some((b) => b.type === "text" && b.text === "prepared correction"),
    );
    while (userEvents().length === 0 && Date.now() - deadline < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(userEvents()).toHaveLength(1);
    expect(userEvents()[0]?.images).toHaveLength(1);
    expect(userEvents()[0]?.files).toHaveLength(1);
    expect(hookCalls).toBe(1);
    expect(s.listFollowUps()).toEqual([]);
    expect(internals.steeringQueue).toEqual([]);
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
        return { action: "allow", rewrittenPrompt: "prepared correction", warnings: [] };
      }
      return { action: "allow", warnings: [] };
    };

    const original = s.prompt("blocked original");
    const start = Date.now();
    while (!originalHookStarted && Date.now() - start < 1000) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(originalHookStarted).toBe(true);
    expect(await s.prompt("correction", undefined, undefined, { delivery: "steer" })).toBe("steered");
    releaseOriginal();
    expect(await original).toBe("started");

    const deadline = Date.now();
    const userEvents = () => s.getEvents().filter(
      (e): e is Extract<Event, { type: "message" }> =>
        e.type === "message" && e.role === "user" &&
        e.content.some((b) => b.type === "text" && b.text === "prepared correction"),
    );
    while (userEvents().length === 0 && Date.now() - deadline < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(userEvents()).toHaveLength(1);
    expect(correctionHookCalls).toBe(1);
  });

  it("unconsumed user steers convert to prepared follow-ups ahead of ordinary queued input", async () => {
    const s = await makeSession();
    const internals = s as unknown as {
      steeringQueue: Array<{
        id?: string;
        source: "user" | "system";
        text: string;
        savedFiles?: Array<{ name: string; path: string; bytes: number }>;
        delivery: "steer" | "followup";
      }>;
    };
    internals.steeringQueue.push({
      id: "st_late",
      source: "user",
      text: "prepared correction",
      savedFiles: [{ name: "note.txt", path: "/tmp/note.txt", bytes: 5 }],
      delivery: "steer",
    });
    s.enqueueFollowUp({ text: "ordinary queued" });

    expect(convertUnconsumedSteeringToFollowUps(s as never)).toBe(1);
    expect(s.listFollowUps().map((x) => x.text)).toEqual(["prepared correction", "ordinary queued"]);
    expect(s.listFollowUps()[0]?.prepared).toBe(true);
    expect(s.listFollowUps()[0]?.savedFiles?.[0]?.name).toBe("note.txt");
    expect(internals.steeringQueue).toEqual([]);
  });

  it("removeFollowUp and clearFollowUps update the queue", async () => {
    const s = await makeSession();
    const a = s.enqueueFollowUp({ text: "a" });
    s.enqueueFollowUp({ text: "b" });
    expect(s.listFollowUps()).toHaveLength(2);
    expect(s.removeFollowUp(a.id)).toBe(true);
    expect(s.listFollowUps().map((x) => x.text)).toEqual(["b"]);
    s.clearFollowUps();
    expect(s.listFollowUps()).toEqual([]);
  });

  it("updateFollowUp edits text in place and rejects empty", async () => {
    const s = await makeSession();
    const events: Event[] = [];
    s.subscribe((e) => events.push(e));
    const a = s.enqueueFollowUp({ text: "old" });
    s.enqueueFollowUp({ text: "keep" });
    expect(s.updateFollowUp(a.id, "  revised message  ")).toBe(true);
    expect(s.listFollowUps().map((x) => x.text)).toEqual(["revised message", "keep"]);
    expect(events.some((e) => e.type === "followup" && e.action === "updated")).toBe(true);
    expect(s.updateFollowUp(a.id, "   ")).toBe(false);
    expect(s.listFollowUps().map((x) => x.text)).toEqual(["revised message", "keep"]);
    expect(s.updateFollowUp("missing", "x")).toBe(false);

    const prepared = s.enqueueFollowUp({ text: "prepared in transition" });
    const internals = s as unknown as { followUpQueue: Array<{ id: string; prepared?: true }> };
    const row = internals.followUpQueue.find((x) => x.id === prepared.id);
    if (row) row.prepared = true;
    expect(s.updateFollowUp(prepared.id, "edited")).toBe(false);
  });

  it("send-now moves a prepared queued item into the steer lane without reprocessing it", async () => {
    const s = await makeSession();
    const internals = s as unknown as {
      cancelController: AbortController | null;
      followUpQueue: Array<{
        id: string;
        text: string;
        prepared?: true;
        images?: unknown[];
        savedFiles?: Array<{ name: string; path: string; bytes: number }>;
      }>;
      steeringQueue: Array<{ id?: string; text: string; savedFiles?: Array<{ name: string }> }>;
    };
    internals.cancelController = new AbortController();
    const item = s.enqueueFollowUp({ text: "prepared correction" });
    const row = internals.followUpQueue.find((x) => x.id === item.id);
    if (row) {
      row.prepared = true;
      row.savedFiles = [{ name: "note.txt", path: "/tmp/note.txt", bytes: 5 }];
    }

    await expect(s.sendFollowUpNow(item.id)).resolves.toBe("steered");
    expect(internals.steeringQueue.map((x) => x.text)).toEqual(["prepared correction"]);
    expect(internals.steeringQueue[0]?.id).toBe(item.id);
    expect(internals.steeringQueue[0]?.savedFiles?.[0]?.name).toBe("note.txt");
    expect(s.listFollowUps()).toEqual([]);
    internals.cancelController = null;
  });


  it("rejects invalid uploads at admission before queueing or claiming them", async () => {
    const s = await makeSession();
    const badFile = [{ name: "empty.txt", mediaType: "text/plain", base64: "" }];
    (s as unknown as { cancelController: AbortController | null }).cancelController =
      new AbortController();
    expect(await s.prompt("bad", undefined, badFile, { delivery: "queue" })).toBe("rejected");
    expect(s.listFollowUps()).toEqual([]);
    (s as unknown as { cancelController: AbortController | null }).cancelController = null;

    expect(await s.prompt("bad", undefined, badFile)).toBe("rejected");
    expect((s as unknown as { claimedFollowUps: unknown[] }).claimedFollowUps).toEqual([]);
    expect(s.getEvents().some((e) => e.type === "message" && e.role === "user")).toBe(false);
  });

  it("sendFollowUpNow injects into the current run without cancelling", async () => {
    const s = await makeSession();
    const ac = new AbortController();
    (s as unknown as { cancelController: AbortController | null }).cancelController = ac;
    s.enqueueFollowUp({ text: "later" });
    const now = s.enqueueFollowUp({ text: "correct course" });
    expect(await s.sendFollowUpNow(now.id)).toBe("steered");
    expect(s.listFollowUps().map((x) => x.text)).toEqual(["later"]);
    expect(ac.signal.aborted).toBe(false);
    const steered = (
      s as unknown as { steeringQueue: Array<{ source: string; text: string }> }
    ).steeringQueue;
    expect(steered.map((x) => x.text)).toEqual(["correct course"]);
  });


  it("sendFollowUpNow preserves queued attachments and the inbox identity", async () => {
    const s = await makeSession();
    (s as unknown as { cancelController: AbortController | null }).cancelController =
      new AbortController();
    const now = s.enqueueFollowUp({
      text: "look at this",
      images: [{ mediaType: "image/png", base64: "aGVsbG8=" }],
      files: [{ name: "note.txt", mediaType: "text/plain", base64: "aGVsbG8=" }],
    });
    expect(await s.sendFollowUpNow(now.id)).toBe("steered");
    expect(s.listFollowUps()).toEqual([]);
    const steered = (
      s as unknown as {
        steeringQueue: Array<{
          id?: string;
          text: string;
          images?: unknown[];
          savedFiles?: Array<{ name: string }>;
        }>;
      }
    ).steeringQueue;
    expect(steered).toHaveLength(1);
    expect(steered[0]?.id).toBe(now.id);
    expect(steered[0]?.images).toHaveLength(1);
    expect(steered[0]?.savedFiles?.map((x) => x.name)).toEqual(["note.txt"]);
    expect((s as unknown as { claimedFollowUps: unknown[] }).claimedFollowUps).toEqual([]);
    (s as unknown as { cancelController: AbortController | null }).cancelController = null;
  });

  it("sendFollowUpNow rejects an invalid queued file without losing it as a permanent claim", async () => {
    const s = await makeSession();
    (s as unknown as { cancelController: AbortController | null }).cancelController =
      new AbortController();
    const now = s.enqueueFollowUp({
      text: "bad upload",
      files: [{ name: "empty.txt", mediaType: "text/plain", base64: "" }],
    });
    expect(await s.sendFollowUpNow(now.id)).toBe("rejected");
    expect(s.listFollowUps()).toEqual([]);
    expect((s as unknown as { claimedFollowUps: unknown[] }).claimedFollowUps).toEqual([]);
    expect((s as unknown as { steeringQueue: unknown[] }).steeringQueue).toEqual([]);
    (s as unknown as { cancelController: AbortController | null }).cancelController = null;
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
    s.enqueueFollowUp({ text: "blocked queued input" });
    await (s as unknown as { drainFollowUps(): Promise<void> }).drainFollowUps();
    expect(s.listFollowUps()).toEqual([]);
    expect((s as unknown as { claimedFollowUps: unknown[] }).claimedFollowUps).toEqual([]);
    expect(s.getEvents().some(
      (e) => e.type === "error" && e.message.includes("prompt blocked by UserPromptSubmit hook"),
    )).toBe(true);
  });

  it("consumes a restored queued item whose attachment is permanently invalid", async () => {
    const s = await makeSession();
    s.enqueueFollowUp({
      text: "legacy bad upload",
      files: [{ name: "empty.txt", mediaType: "text/plain", base64: "" }],
    });
    await (s as unknown as { drainFollowUps(): Promise<void> }).drainFollowUps();
    expect(s.listFollowUps()).toEqual([]);
    expect((s as unknown as { claimedFollowUps: unknown[] }).claimedFollowUps).toEqual([]);
    expect(s.getEvents().some(
      (e) => e.type === "error" && e.message.includes("invalid attachment"),
    )).toBe(true);
  });

  it("drain requeues a claimed follow-up when prompting never persists its user event", async () => {
    const item = { id: "fu_crash", text: "do not lose me", queuedAt: 1 };
    const calls: Array<unknown> = [];
    const host = {
      disposed: false,
      drainingFollowUps: false,
      steeringQueue: [],
      steerController: null,
      followUpQueue: [item],
      claimedFollowUps: [],
      isBusy: () => false,
      prompt: (...args: Array<unknown>) => {
        calls.push(args);
        return Promise.resolve("started");
      },
      hasUserEventForInboxItem: () => false,
      notify: () => undefined,
      persistInbox: () => undefined,
    };
    await drainFollowUps(host);
    expect(calls[0]?.[3]).toEqual(expect.objectContaining({ inboxItemId: "fu_crash" }));
    expect(host.followUpQueue.map((x) => x.id)).toEqual(["fu_crash"]);
    expect(host.claimedFollowUps).toEqual([]);
  });

  it("drain acknowledges a claimed follow-up once its user event exists", async () => {
    const item = { id: "fu_done", text: "consumed", queuedAt: 1 };
    const host = {
      disposed: false,
      drainingFollowUps: false,
      steeringQueue: [],
      steerController: null,
      followUpQueue: [item],
      claimedFollowUps: [],
      isBusy: () => false,
      prompt: () => Promise.resolve("started"),
      hasUserEventForInboxItem: () => true,
      notify: () => undefined,
      persistInbox: () => undefined,
    };
    await drainFollowUps(host);
    expect(host.followUpQueue).toEqual([]);
    expect(host.claimedFollowUps).toEqual([]);
  });

  it("end-to-end drain consumes the inbox item into exactly one user event", async () => {
    const s = await makeSession();
    await s.setTitle("test");
    const item = s.enqueueFollowUp({ text: "queued input" });
    await (s as unknown as { drainFollowUps(): Promise<void> }).drainFollowUps();
    const userEvents = (s.getEvents() as Event[]).filter(
      (e) => e.type === "message" && e.role === "user" && e.inboxItemId === item.id,
    );
    expect(userEvents).toHaveLength(1);
    expect(s.listFollowUps()).toEqual([]);
    expect((s as unknown as { claimedFollowUps: unknown[] }).claimedFollowUps).toEqual([]);
  });
});

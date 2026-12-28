import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

import { Session } from "@codepilot/session/session.js";
import { clearSessionInbox, inboxSidecarPath } from "@codepilot/session/sessionInbox.js";
import type { ChatProvider, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "../src/types.js";
import { uploadsDir } from "@codepilot/workspace/promptFiles.js";
import { projectStateRoot } from "@codepilot/platform/projectState.js";
import { rmTree } from "./helpers/rmTree.js";

const instantProvider: ChatProvider = {
  name: "mock",
  defaultModel: "mock",
  smallModel: "mock",
  async *stream(): AsyncIterable<StreamEvent> {
    yield { kind: "text_delta", messageId: "m", text: "ok" };
    yield { kind: "done", finishReason: "stop" };
  },
};

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function userText(e: Event): string {
  if (e.type !== "message" || e.role !== "user") return "";
  return e.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
}

type HookPatch = {
  hooks: {
    runUserPromptSubmit(text: string): Promise<{
      action: "allow" | "block";
      reason?: string;
      rewrittenPrompt?: string;
      warnings: string[];
    }>;
  };
  persistEvent(e: Event): Promise<void>;
};

describe("direct prompt durable admission", () => {
  let dir: string;
  let session: Session;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    if (session) await clearSessionInbox(session.id).catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function makeSession() {
    dir = mkdtempSync(join(tmpdir(), "direct-inbox-"));
    session = new Session(`test_direct_${Date.now()}_${randomUUID().slice(0, 8)}`, {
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
    await session.lifecycle.init();
    await session.meta.setTitle("test");
    return session;
  }

  it("claims fresh input before preprocessing and consumes it into exactly one linked user event", async () => {
    const s = await makeSession();
    const internals = s as unknown as HookPatch;
    const originalHook = internals.hooks.runUserPromptSubmit.bind(internals.hooks);
    let claimedAtPreprocessing: string | undefined;
    internals.hooks.runUserPromptSubmit = async (text) => {
      const sidecar = JSON.parse(readFileSync(inboxSidecarPath(s.id), "utf8")) as {
        claimedFollowUps?: Array<{ id?: string; text?: string }>;
      };
      expect(sidecar.claimedFollowUps).toHaveLength(1);
      expect(sidecar.claimedFollowUps?.[0]?.text).toBe(text);
      claimedAtPreprocessing = sidecar.claimedFollowUps?.[0]?.id;
      return originalHook(text);
    };

    expect(await s.turns.prompt("direct input")).toBe("started");
    expect(typeof claimedAtPreprocessing).toBe("string");
    const linked = s.history.getEvents().filter((e) => e.type === "message" && e.role === "user" && e.inboxItemId === claimedAtPreprocessing);
    expect(linked).toHaveLength(1);
    expect(existsSync(inboxSidecarPath(s.id))).toBe(false);
  });

  it("requeues fresh input when its authoritative user event never becomes durable", async () => {
    const s = await makeSession();
    const internals = s as unknown as HookPatch;
    const originalPersist = internals.persistEvent.bind(s);
    internals.persistEvent = async (e) => {
      if (e.type === "message" && e.role === "user" && e.inboxItemId) {
        throw new Error("simulated durability failure");
      }
      return originalPersist(e);
    };

    expect(await s.turns.prompt("must not be lost")).toBe("started");
    const sidecar = JSON.parse(readFileSync(inboxSidecarPath(s.id), "utf8")) as {
      followUps?: Array<{ text?: string }>;
      claimedFollowUps?: unknown[];
    };
    expect(sidecar.claimedFollowUps).toEqual([]);
    expect(sidecar.followUps?.map((i) => i.text)).toEqual(["must not be lost"]);
  });

  it("requeues fresh input when attachment preprocessing fails before delivery", async () => {
    const s = await makeSession();
    // A malformed/empty upload is rejected at admission; this test instead
    // simulates a transient filesystem failure after validation by blocking
    // the per-project uploads directory with a plain file.
    const blockedUploadsDir = uploadsDir(dir);
    mkdirSync(dirname(blockedUploadsDir), { recursive: true });
    writeFileSync(blockedUploadsDir, "not a directory");
    try {
      expect(await s.turns.prompt("attachment input", undefined, [{ name: "note.txt", mediaType: "text/plain", base64: "aGVsbG8=" }])).toBe("started");
      const sidecar = JSON.parse(readFileSync(inboxSidecarPath(s.id), "utf8")) as {
        followUps?: Array<{ text?: string; files?: Array<{ name?: string }> }>;
        claimedFollowUps?: unknown[];
      };
      expect(sidecar.claimedFollowUps).toEqual([]);
      expect(sidecar.followUps).toHaveLength(1);
      expect(sidecar.followUps?.[0]?.text).toBe("attachment input");
      expect(sidecar.followUps?.[0]?.files?.[0]?.name).toBe("note.txt");
    } finally {
      rmTree(projectStateRoot(dir));
    }
  });

  it("does not let later queued input bypass fresh input whose preprocessing failed", async () => {
    const s = await makeSession();
    const internals = s as unknown as HookPatch;
    let originalHookStarted = false;
    let releaseOriginal!: () => void;
    const originalGate = new Promise<void>((resolve) => {
      releaseOriginal = resolve;
    });
    internals.hooks.runUserPromptSubmit = async (text) => {
      if (text === "attachment input") {
        originalHookStarted = true;
        await originalGate;
      }
      return { action: "allow", warnings: [] };
    };
    const blockedUploadsDir = uploadsDir(dir);
    mkdirSync(dirname(blockedUploadsDir), { recursive: true });
    writeFileSync(blockedUploadsDir, "not a directory");
    try {
      const original = s.turns.prompt("attachment input", undefined, [{ name: "note.txt", mediaType: "text/plain", base64: "aGVsbG8=" }]);
      await waitFor(() => originalHookStarted);
      expect(
        await s.turns.prompt("later input", undefined, undefined, {
          delivery: "queue",
        }),
      ).toBe("queued");
      releaseOriginal();
      expect(await original).toBe("started");

      const sidecar = JSON.parse(readFileSync(inboxSidecarPath(s.id), "utf8")) as {
        followUps?: Array<{ text?: string }>;
      };
      expect(sidecar.followUps?.map((i) => i.text)).toEqual(["attachment input", "later input"]);
      expect(s.history.getEvents().some((e) => userText(e) === "later input")).toBe(false);
    } finally {
      rmTree(projectStateRoot(dir));
    }
  });

  it("does not requeue input that a blocking prompt hook consumed by rejection", async () => {
    const s = await makeSession();
    const internals = s as unknown as HookPatch;
    internals.hooks.runUserPromptSubmit = async () => ({
      action: "block",
      reason: "policy",
      warnings: [],
    });

    expect(await s.turns.prompt("blocked input")).toBe("started");
    expect(existsSync(inboxSidecarPath(s.id))).toBe(false);
    expect(s.history.getEvents().some((e) => e.type === "error" && e.message.includes("prompt blocked by UserPromptSubmit hook"))).toBe(true);
  });

  it("restores dead-turn steers as prepared input ahead of the waking queue", async () => {
    dir = mkdtempSync(join(tmpdir(), "direct-inbox-restore-steer-"));
    const id = `test_restore_steer_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const options = {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo" as const,
        sandbox: { mode: "off" as const },
        autoCompact: false,
        autoMemoryEnabled: false,
      },
      model: "mock-model",
      provider: instantProvider,
      pluginRuntimes: false,
    };
    session = new Session(id, options);
    await session.lifecycle.init();
    await session.meta.setTitle("test");
    expect(session.turns.steer("restored correction")).toBe("steered");
    session.followups.enqueueFollowUp({ text: "ordinary restored" });
    await session.lifecycle.dispose();

    session = new Session(id, options);
    await session.lifecycle.init();
    expect(session.inbox.listSteering()).toEqual([]);
    expect(session.followups.listFollowUps().map((i) => [i.text, i.preparedText, i.prepared === true])).toEqual([
      ["restored correction", "restored correction", true],
      ["ordinary restored", undefined, false],
    ]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(session.history.getEvents().filter((e) => e.type === "message" && e.role === "user")).toHaveLength(0);

    expect(await session.turns.prompt("waking input")).toBe("queued");
    await waitFor(() => !existsSync(inboxSidecarPath(session.id)), 15_000);
    const texts = session.history
      .getEvents()
      .filter((e) => e.type === "message" && e.role === "user")
      .map(userText);
    expect(texts).toEqual(["restored correction", "ordinary restored", "waking input"]);
  }, 30_000);

  it("backfills admission seq for legacy restored input and sequences later admissions after it", async () => {
    dir = mkdtempSync(join(tmpdir(), "direct-inbox-restore-seq-"));
    const id = `test_restore_seq_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const options = {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo" as const,
        sandbox: { mode: "off" as const },
        autoCompact: false,
        autoMemoryEnabled: false,
      },
      model: "mock-model",
      provider: instantProvider,
      pluginRuntimes: false,
    };
    // A legacy sidecar written before admission seq existed: items carry no seq.
    const sidecarPath = inboxSidecarPath(id);
    mkdirSync(dirname(sidecarPath), { recursive: true });
    writeFileSync(
      sidecarPath,
      `${JSON.stringify({
        version: 1,
        steering: [],
        followUps: [
          { id: "fu_legacy1", text: "legacy one", queuedAt: 1 },
          { id: "fu_legacy2", text: "legacy two", queuedAt: 2 },
        ],
        claimedFollowUps: [],
        claimedSteering: [],
      })}\n`,
    );

    session = new Session(id, options);
    await session.lifecycle.init();
    const items = session.followups.listFollowUps();
    expect(items.map((i) => i.text)).toEqual(["legacy one", "legacy two"]);
    expect(items.every((i) => typeof i.seq === "number")).toBe(true);
    expect(items[0]!.seq!).toBeLessThan(items[1]!.seq!);
    // The backfill is durable: the sidecar now carries seq for ordering across
    // future restarts.
    const persisted = JSON.parse(readFileSync(inboxSidecarPath(id), "utf8")) as {
      followUps: Array<{ text: string; seq?: number }>;
    };
    expect(persisted.followUps.every((i) => typeof i.seq === "number")).toBe(true);

    // New admissions continue above the restored floor instead of colliding
    // with pre-restart sequence values.
    session.followups.enqueueFollowUp({ text: "fresh" });
    const fresh = session.followups.listFollowUps().find((i) => i.text === "fresh");
    expect(fresh!.seq!).toBeGreaterThan(items[1]!.seq!);
  });

  it("does not auto-run restored input, but a waking prompt drains it in admission order", async () => {
    dir = mkdtempSync(join(tmpdir(), "direct-inbox-restore-"));
    const id = `test_restore_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const options = {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo" as const,
        sandbox: { mode: "off" as const },
        autoCompact: false,
        autoMemoryEnabled: false,
      },
      model: "mock-model",
      provider: instantProvider,
      pluginRuntimes: false,
    };
    session = new Session(id, options);
    await session.lifecycle.init();
    await session.meta.setTitle("test");
    session.followups.enqueueFollowUp({ text: "first restored" });
    session.followups.enqueueFollowUp({ text: "second restored" });
    await session.lifecycle.dispose();

    session = new Session(id, options);
    await session.lifecycle.init();
    expect(session.followups.listFollowUps().map((i) => i.text)).toEqual(["first restored", "second restored"]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(session.history.getEvents().filter((e) => e.type === "message" && e.role === "user")).toHaveLength(0);

    expect(await session.turns.prompt("waking input")).toBe("queued");
    await waitFor(() => !existsSync(inboxSidecarPath(session.id)), 15_000);
    const texts = session.history
      .getEvents()
      .filter((e) => e.type === "message" && e.role === "user")
      .map(userText);
    expect(texts).toEqual(["first restored", "second restored", "waking input"]);
    expect(existsSync(inboxSidecarPath(session.id))).toBe(false);
  }, 30_000);
});

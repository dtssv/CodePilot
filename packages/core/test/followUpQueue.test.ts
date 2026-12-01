import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "../src/session/session.js";
import type { ChatProvider, StreamEvent } from "../src/providers/types.js";
import type { Event } from "../src/types.js";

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
      },
      model: "mock-model",
      provider: instantProvider,
      pluginRuntimes: false,
    });
    await session.init();
    return session;
  }

  it("prompt returns queued when already busy", async () => {
    const s = await makeSession();
    const events: Event[] = [];
    s.subscribe((e) => events.push(e));
    (s as unknown as { cancelController: AbortController | null }).cancelController =
      new AbortController();
    expect(s.isBusy()).toBe(true);
    expect(await s.prompt("follow")).toBe("queued");
    expect(s.listFollowUps().map((x) => x.text)).toEqual(["follow"]);
    expect(events.some((e) => e.type === "followup" && e.action === "queued")).toBe(true);
    (s as unknown as { cancelController: AbortController | null }).cancelController = null;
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
  });

  it("sendFollowUpNow injects into the current run without cancelling", async () => {
    const s = await makeSession();
    const ac = new AbortController();
    (s as unknown as { cancelController: AbortController | null }).cancelController = ac;
    s.enqueueFollowUp({ text: "later" });
    const now = s.enqueueFollowUp({ text: "correct course" });
    expect(s.sendFollowUpNow(now.id)).toBe("steered");
    expect(s.listFollowUps().map((x) => x.text)).toEqual(["later"]);
    expect(ac.signal.aborted).toBe(false);
    const steered = (
      s as unknown as { steeringQueue: Array<{ source: string; text: string }> }
    ).steeringQueue;
    expect(steered.map((x) => x.text)).toEqual(["correct course"]);
  });
});

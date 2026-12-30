import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { Session } from "@codepilot/session/session.js";
import { SESSIONS_DIR, sessionPath } from "@codepilot/session/sessionUtils.js";
import { clearSessionInbox } from "@codepilot/session/sessionInbox.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "../src/types.js";

class CaptureProvider implements ChatProvider {
  readonly name = "mock";
  defaultModel = "mock";
  smallModel = "mock";
  calls: StreamChatOptions[] = [];

  constructor(
    private readonly failure?: string,
    private readonly onCall?: (callIndex: number) => void,
    private readonly replyText = "ok",
  ) {}

  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls.push(opts);
    this.onCall?.(this.calls.length);
    if (this.failure) {
      yield { kind: "error", message: this.failure };
      return;
    }
    yield { kind: "text_delta", messageId: "m", text: this.replyText };
    yield { kind: "done", finishReason: "stop" };
  }
}

function seed(id: string, events: Event[]): void {
  mkdirSync(SESSIONS_DIR, { recursive: true });
  writeFileSync(sessionPath(id), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf-8");
}

function persisted(id: string): Event[] {
  return readFileSync(sessionPath(id), "utf-8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Event);
}

function cleanup(id: string): void {
  for (const suffix of ["jsonl", "title", "cwd", "state", "history.md"]) {
    const path = join(SESSIONS_DIR, `${id}.${suffix}`);
    if (existsSync(path)) rmSync(path, { force: true });
  }
}

function sentText(provider: CaptureProvider): string {
  return provider.calls
    .flatMap((call) => call.messages)
    .flatMap((message) => message.content)
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

describe("durable system notices", () => {
  let dir = "";
  let session: Session | undefined;
  const ids: string[] = [];

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    session = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    for (const id of ids.splice(0)) {
      await clearSessionInbox(id).catch(() => undefined);
      cleanup(id);
    }
  });

  async function openSession(id: string, provider: CaptureProvider): Promise<Session> {
    dir = mkdtempSync(join(tmpdir(), "durable-notice-"));
    session = new Session(id, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock",
        apiKey: "x",
        baseURL: "http://127.0.0.1:9/v1",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoMemoryEnabled: false,
        maxRetries: 0,
        stopVerify: "off",
        maxTokens: 256,
        contextWindow: 32_000,
        compactionThreshold: 0.5,
      },
      model: "mock",
      provider,
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    await session.meta.setTitle("test");
    return session;
  }

  function seedNoticeSession(kind: "plain" | "failed-receipt", noticeKind = "test_background_notice"): { id: string; noticeId: string } {
    const id = `notice_${kind}_${randomUUID().slice(0, 8)}`;
    ids.push(id);
    const noticeId = `bg_test_${kind}`;
    seed(id, [
      {
        type: "system_notice",
        id: noticeId,
        kind: noticeKind,
        text: `[background sub-agent sub_test finished] objective: inspect\n\nresult body`,
      },
    ]);
    return { id, noticeId };
  }

  it("writes a background registry completion as a durable system_notice", async () => {
    const id = `notice_live_${randomUUID().slice(0, 8)}`;
    ids.push(id);
    const provider = new CaptureProvider();
    const s = await openSession(id, provider);
    const internals = s as unknown as {
      backgroundSubagents: {
        register(args: {
          sessionId: string;
          objective: string;
          runSeq: number;
          controller: AbortController;
          done: Promise<{ conclusion: string; steps: number; ok: boolean }>;
        }): void;
      };
    };
    let finish!: (value: { conclusion: string; steps: number; ok: boolean }) => void;
    const done = new Promise<{
      conclusion: string;
      steps: number;
      ok: boolean;
    }>((resolve) => {
      finish = resolve;
    });
    internals.backgroundSubagents.register({
      sessionId: "sub_live",
      objective: "inspect the tree",
      runSeq: 7,
      controller: new AbortController(),
      done,
    });
    finish({ conclusion: "result body", steps: 2, ok: true });
    for (let i = 0; i < 100 && !s.history.getEvents().some((e) => e.type === "system_notice"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const notice = s.history.getEvents().find((e): e is Extract<Event, { type: "system_notice" }> => e.type === "system_notice");
    expect(notice).toMatchObject({
      kind: "background_subagent_completion",
      id: "bg_7_sub_live",
    });
    expect(notice?.text).toContain("background sub-agent sub_live finished");
    expect(notice?.text).toContain("objective: inspect the tree");
    expect(notice?.text).toContain("result body");
    expect(notice?.text).toContain('continue_session_id: "sub_live"');
  });

  it("does not end a busy run before a just-arrived background completion is delivered", async () => {
    const id = `notice_race_${randomUUID().slice(0, 8)}`;
    ids.push(id);
    let finish!: (value: { conclusion: string; steps: number; ok: boolean }) => void;
    const done = new Promise<{
      conclusion: string;
      steps: number;
      ok: boolean;
    }>((resolve) => {
      finish = resolve;
    });
    const provider = new CaptureProvider(undefined, (callIndex) => {
      if (callIndex === 1) finish({ conclusion: "late result", steps: 1, ok: true });
    });
    const s = await openSession(id, provider);
    const internals = s as unknown as {
      backgroundSubagents: {
        register(args: {
          sessionId: string;
          objective: string;
          runSeq: number;
          controller: AbortController;
          done: Promise<{ conclusion: string; steps: number; ok: boolean }>;
        }): void;
      };
    };
    internals.backgroundSubagents.register({
      sessionId: "sub_late",
      objective: "finish during stream",
      runSeq: 3,
      controller: new AbortController(),
      done,
    });

    await s.turns.prompt("continue");

    expect(provider.calls.length).toBeGreaterThanOrEqual(2);
    const secondText = provider.calls[1]!.messages.flatMap((message) => message.content)
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    expect(secondText).toContain("background sub-agent sub_late finished");
    expect(secondText).toContain("late result");
    const notice = s.history.getEvents().find((e): e is Extract<Event, { type: "system_notice" }> => e.type === "system_notice");
    expect(notice?.id).toBeTruthy();
    const requests = persisted(id).filter((e): e is Extract<Event, { type: "request" }> => e.type === "request");
    expect(requests.at(-1)?.ok).toBe(true);
    expect(requests.at(-1)?.systemNoticeIds).toContain(notice?.id);
  });

  it("still delivers a pending notice after compaction removes it from the live transcript", async () => {
    const id = `notice_compact_${randomUUID().slice(0, 8)}`;
    ids.push(id);
    const noticeId = `bg_compact_test`;
    const history: Event[] = [
      {
        type: "system_notice",
        id: noticeId,
        kind: "test_background_notice",
        text: "[background sub-agent sub_compact finished] objective: compact\n\ncompacted result",
      },
    ];
    for (let i = 0; i < 40; i++) {
      history.push({
        type: "message",
        id: `u${i}`,
        role: "user",
        content: [{ type: "text", text: `turn ${i} ${"word ".repeat(200)}` }],
      });
    }
    seed(id, history);
    const summaryReply = [
      "## Goals",
      "- deliver the pending notice",
      "## Concepts",
      "- none",
      "## Key files",
      "- none",
      "## Errors",
      "- none",
      "## Done",
      "- none",
      "## Pending",
      "- none",
      "## Current",
      "- compacted history",
      "## Up next",
      "- deliver notice",
      "## Critical",
      "- none",
    ].join("\n");
    const provider = new CaptureProvider(undefined, undefined, summaryReply);
    const s = await openSession(id, provider);
    await s.compaction.compact();
    expect(s.history.getEvents().some((e) => e.type === "system_notice")).toBe(false);

    await s.turns.prompt("continue");

    expect(sentText(provider)).toContain("background sub-agent sub_compact finished");
    expect(sentText(provider)).toContain("compacted result");
    const requests = persisted(id).filter((e): e is Extract<Event, { type: "request" }> => e.type === "request");
    expect(requests.at(-1)?.ok).toBe(true);
    expect(requests.at(-1)?.systemNoticeIds).toContain(noticeId);
  });

  it("delivers a persisted notice after reload and acknowledges it exactly once", async () => {
    const { id, noticeId } = seedNoticeSession("plain");
    const firstProvider = new CaptureProvider();
    const first = await openSession(id, firstProvider);
    await first.turns.prompt("continue");

    expect(sentText(firstProvider)).toContain("<system_notice>");
    expect(sentText(firstProvider)).toContain("background sub-agent sub_test finished");
    expect(sentText(firstProvider)).toContain("result body");
    const transcriptUserNotice = first.history
      .getEvents()
      .some(
        (e) =>
          e.type === "message" && e.role === "user" && e.content.some((b) => b.type === "text" && b.text.includes("background sub-agent sub_test finished")),
      );
    expect(transcriptUserNotice).toBe(false);
    const firstRequests = persisted(id).filter((e): e is Extract<Event, { type: "request" }> => e.type === "request");
    expect(firstRequests.at(-1)?.ok).toBe(true);
    expect(firstRequests.at(-1)?.systemNoticeIds).toContain(noticeId);
    await first.lifecycle.dispose();
    session = undefined;

    const secondProvider = new CaptureProvider();
    const second = await openSession(id, secondProvider);
    await second.turns.prompt("next turn");
    expect(sentText(secondProvider)).not.toContain("background sub-agent sub_test finished");
  });

  it("wakes an idle reloaded session for an unacknowledged completion notice", async () => {
    const { id, noticeId } = seedNoticeSession("plain", "background_subagent_completion");
    // This regression covers the completion lane specifically (not the generic
    // durability lane above): merely opening the session must start an
    // engine-only continuation that carries the durable notice to the model.
    const provider = new CaptureProvider();
    const s = await openSession(id, provider);
    for (let i = 0; i < 1000 && provider.calls.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(provider.calls.length).toBeGreaterThan(0);
    for (let i = 0; i < 1000 && !persisted(id).some((e) => e.type === "request"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(sentText(provider)).toContain("background sub-agent sub_test finished");
    expect(s.history.getEvents().some((e) => e.type === "message" && e.role === "user")).toBe(false);
    const requests = persisted(id).filter((e): e is Extract<Event, { type: "request" }> => e.type === "request");
    expect(requests.at(-1)?.ok).toBe(true);
    expect(requests.at(-1)?.systemNoticeIds).toContain(noticeId);
  });

  it("redelivers after a failed request because failure is not a delivery receipt", async () => {
    const { id, noticeId } = seedNoticeSession("failed-receipt");
    const failingProvider = new CaptureProvider("provider exploded");
    const first = await openSession(id, failingProvider);
    await first.turns.prompt("continue");

    const firstRequests = persisted(id).filter((e): e is Extract<Event, { type: "request" }> => e.type === "request");
    expect(firstRequests.at(-1)?.ok).toBe(false);
    expect(firstRequests.at(-1)?.systemNoticeIds).toContain(noticeId);
    await first.lifecycle.dispose();
    session = undefined;

    const secondProvider = new CaptureProvider();
    const second = await openSession(id, secondProvider);
    await second.turns.prompt("next turn");
    expect(sentText(secondProvider)).toContain("background sub-agent sub_test finished");
    const secondRequests = persisted(id).filter((e): e is Extract<Event, { type: "request" }> => e.type === "request");
    expect(secondRequests.at(-1)?.ok).toBe(true);
    expect(secondRequests.at(-1)?.systemNoticeIds).toContain(noticeId);
  });
});

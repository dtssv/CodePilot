// Provider-native compaction wiring: Responses requests opt into
// context_management, streamed compaction items become the next turn's opaque
// nativePrefix, and local mutations invalidate that window.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "../src/session.js";
import { CompactionState } from "../src/compactionState.js";
import { adoptNativeCompactionWindow } from "../src/nativeCompaction.js";
import type { ChatProvider, CompactContextOptions, CompactContextResult, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { readPersistedEvents } from "./helpers/sessionTestkit.js";

const ITEM = { type: "compaction", id: "cmp_1", encrypted_content: "opaque-window" };

type PersistedEvent = ReturnType<typeof readPersistedEvents>[number];

async function waitForPersisted(
  session: Session,
  predicate: (events: PersistedEvent[]) => boolean,
  timeoutMs = 5_000,
): Promise<PersistedEvent[]> {
  const deadline = Date.now() + timeoutMs;
  let events: PersistedEvent[] = [];
  while (Date.now() < deadline) {
    events = readPersistedEvents(session.id) as PersistedEvent[];
    if (predicate(events)) return events;
    await new Promise((r) => setTimeout(r, 20));
  }
  return events;
}

class NativeProvider implements ChatProvider {
  readonly name = "openai";
  readonly defaultModel = "gpt-x";
  readonly smallModel = "gpt-x";
  readonly calls: StreamChatOptions[] = [];
  readonly compactCalls: CompactContextOptions[] = [];
  private readonly apiStyle: "responses" | "chat";
  private readonly compactOnFirst: boolean;
  private readonly replyText: string | undefined;
  private readonly rejectFirstCompact: boolean;
  private readonly rejectCompactUnsupported: boolean;
  private readonly rejectContextManagement: boolean;
  private rejectedContextManagement = false;
  private readonly compactGate: Promise<void> | undefined;

  constructor(
    opts: {
      apiStyle?: "responses" | "chat";
      compactOnFirst?: boolean;
      replyText?: string;
      rejectFirstCompact?: boolean;
      rejectCompactUnsupported?: boolean;
      rejectContextManagement?: boolean;
      compactGate?: Promise<void>;
    } = {},
  ) {
    this.apiStyle = opts.apiStyle ?? "responses";
    this.compactOnFirst = opts.compactOnFirst ?? true;
    this.replyText = opts.replyText;
    this.rejectFirstCompact = opts.rejectFirstCompact ?? false;
    this.rejectCompactUnsupported = opts.rejectCompactUnsupported ?? false;
    this.rejectContextManagement = opts.rejectContextManagement ?? false;
    this.compactGate = opts.compactGate;
  }

  describeConfiguration(): Record<string, unknown> {
    return { provider: "openai", apiStyle: this.apiStyle, baseURL: "http://mock.local" };
  }

  async compactContext(opts: CompactContextOptions): Promise<CompactContextResult> {
    this.compactCalls.push(opts);
    if (this.compactGate) await this.compactGate;
    if (this.rejectCompactUnsupported) {
      throw new Error("404: Invalid URL (POST /v1/responses/compact)");
    }
    if (this.rejectFirstCompact && this.compactCalls.length === 1) {
      throw new Error("OpenAI 400: context_length_exceeded: input exceeds the model window");
    }
    return {
      items: [{ type: "compaction", id: "cmp_explicit", encrypted_content: "explicit-window" }],
      coversMessages: opts.messages.length,
      usage: { input: 321, output: 45, costUSD: 0.0012 },
    };
  }

  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    if (opts.auxiliary) {
      yield { kind: "text_delta", messageId: "s", text: "## Goals\n- x\n## Concepts\n- c\n## Key files\n- k\n## Errors\n- e\n## Done\n- d\n## Pending\n- p\n## Current\n- cur\n## Up next\n- up\n## Critical\n- crit" };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    this.calls.push(opts);
    if (this.rejectContextManagement && opts.contextManagement && !this.rejectedContextManagement) {
      this.rejectedContextManagement = true;
      yield {
        kind: "error",
        message: "400: Unknown parameter: 'context_management'",
        failureKind: "fatal",
      };
      return;
    }
    if (this.compactOnFirst && this.calls.length === 1) {
      yield { kind: "native_compaction", messageId: "m1", item: ITEM };
    }
    yield { kind: "text_delta", messageId: "m1", text: this.replyText ?? `reply ${this.calls.length}` };
    yield { kind: "done", finishReason: "stop" };
  }
}

describe("provider-native compaction session wiring", () => {
  let dir = "";
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    session = undefined;
    dir = "";
  });

  async function makeSession(provider: NativeProvider, config: Record<string, unknown> = {}, forcedId?: string): Promise<Session> {
    if (!dir) dir = mkdtempSync(join(tmpdir(), "native-compact-"));
    const id = forcedId ?? `native_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
    const s = new Session(id, {
      cwd: dir,
      config: {
        provider: "openai",
        apiStyle: "responses",
        model: "gpt-x",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
        ...config,
      } as never,
      model: "gpt-x",
      provider,
      pluginRuntimes: false,
    });
    await s.lifecycle.init();
    return s;
  }

  async function promptAndWait(s: Session, text: string): Promise<void> {
    expect(await s.turns.prompt(text)).toBe("started");
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
      const statuses = readPersistedEvents(s.id).filter((e) => e.type === "status");
      const last = statuses.at(-1) as { status?: string } | undefined;
      if (last?.status === "idle") return;
    }
    throw new Error("session never went idle");
  }

  it("adopts the opaque compaction item and replays it as nativePrefix without local trimming", async () => {
    const provider = new NativeProvider();
    session = await makeSession(provider, { nativeCompaction: true });

    await promptAndWait(session, "first");
    expect(provider.calls[0]?.contextManagement).toEqual({ type: "compaction" });
    expect(provider.calls[0]?.nativePrefix).toBeUndefined();
    const diagnostic = readPersistedEvents(session.id).find((e) => e.type === "compaction_diagnostic");
    expect(diagnostic).toMatchObject({
      trigger: "native",
      phase: "adoption",
      implementation: "provider-native",
    });
    expect(JSON.stringify(diagnostic)).not.toContain("opaque-window");

    await promptAndWait(session, "second");
    expect(provider.calls[1]?.contextManagement).toEqual({ type: "compaction" });
    const prefix = provider.calls[1]?.nativePrefix;
    expect(prefix?.coversMessages).toBe(1);
    expect(prefix?.items[0]).toEqual(ITEM);
    expect(prefix?.items.slice(1)).toEqual([{ role: "user", content: [{ type: "input_text", text: "first" }] }]);
    expect((session as unknown as { compactionState: CompactionState }).compactionState.nativeWindow()?.items).toEqual(prefix?.items);
  }, 30_000);

  it("clears the window when context is edited", async () => {
    const provider = new NativeProvider();
    session = await makeSession(provider, { nativeCompaction: true });
    await promptAndWait(session, "first");
    const userEvent = readPersistedEvents(session.id).find((e) => e.type === "message" && e.role === "user")!;
    await session.history.editContext(userEvent.id, "edited");
    await promptAndWait(session, "second");
    expect(provider.calls[1]?.nativePrefix).toBeUndefined();
    expect((session as unknown as { compactionState: CompactionState }).compactionState.nativeWindow()).toBeNull();
  }, 30_000);

  it("stays local when nativeCompaction is on but the wire is not Responses", async () => {
    const provider = new NativeProvider({ apiStyle: "chat" });
    session = await makeSession(provider, { nativeCompaction: true, apiStyle: "chat" });
    await promptAndWait(session, "first");
    expect(provider.calls[0]?.contextManagement).toBeUndefined();
    expect(provider.calls[0]?.nativePrefix).toBeUndefined();
  }, 30_000);

  it("honors the trigger mechanism override while keeping the explicit compact endpoint", async () => {
    const provider = new NativeProvider({ compactOnFirst: false });
    session = await makeSession(provider, {
      nativeCompaction: true,
      nativeCompactionMechanisms: { trigger: false },
    });
    await promptAndWait(session, "first");
    expect(provider.calls[0]?.contextManagement).toBeUndefined();
    await session.compaction.compact();
    expect(provider.compactCalls).toHaveLength(1);
  }, 30_000);

  it("retries once without context_management when the provider rejects it, then records the missing capability", async () => {
    const provider = new NativeProvider({ compactOnFirst: false, rejectContextManagement: true });
    session = await makeSession(provider, { nativeCompaction: true });
    await promptAndWait(session, "first");
    expect(provider.calls.length).toBeGreaterThanOrEqual(2);
    expect(provider.calls[0]?.contextManagement).toEqual({ type: "compaction" });
    expect(provider.calls[1]?.contextManagement).toBeUndefined();
    const events = readPersistedEvents(session.id);
    expect(events.some((e) => e.type === "message" && e.role === "assistant")).toBe(true);
    const diagnostic = events.find(
      (e) => e.type === "compaction_diagnostic" && /context_management/.test((e as { reason?: string }).reason ?? ""),
    );
    expect(diagnostic).toBeTruthy();
  }, 30_000);

  it("disables the native endpoint and falls back locally when the gateway lacks the compact route", async () => {
    const provider = new NativeProvider({ compactOnFirst: false, rejectCompactUnsupported: true });
    session = await makeSession(provider, { nativeCompaction: true, autoCompact: false });
    await promptAndWait(session, "first");
    await session.compaction.compact();
    expect(provider.compactCalls.length).toBe(1);
    const events = await waitForPersisted(session, (list) =>
      list.some(
        (e) =>
          e.type === "compaction_diagnostic" &&
          e.implementation === "provider-native" &&
          /compact endpoint unsupported/.test((e as { reason?: string }).reason ?? ""),
      ),
    );
    expect(
      events.some(
        (e) =>
          e.type === "compaction_diagnostic" &&
          e.implementation === "provider-native" &&
          /compact endpoint unsupported/.test((e as { reason?: string }).reason ?? ""),
      ),
    ).toBe(true);
    expect((session as unknown as { compactionState: CompactionState }).compactionState.nativeWindow()).toBeNull();
    // A second manual compact must not call the disabled endpoint again.
    await session.compaction.compact();
    expect(provider.compactCalls.length).toBe(1);
  }, 30_000);

  it("persists an explicit native compaction window across reload and replays it", async () => {
    const provider = new NativeProvider({ compactOnFirst: false });
    session = await makeSession(provider, { nativeCompaction: true }, "native_explicit_reload");
    await promptAndWait(session, "first");

    await session.compaction.compact();
    expect(provider.compactCalls).toHaveLength(1);
    const window = (session as unknown as { compactionState: CompactionState }).compactionState.nativeWindow();
    expect(window?.items).toEqual([{ type: "compaction", id: "cmp_explicit", encrypted_content: "explicit-window" }]);
    expect(window?.coversMessages).toBeGreaterThan(0);
    const events = await waitForPersisted(
      session,
      (list) =>
        list.some((e) => e.type === "native_compaction" && e.action === "adopt") &&
        list.some((e) => e.type === "compaction_diagnostic" && e.implementation === "provider-native" && e.trigger === "manual"),
    );
    expect(events.some((e) => e.type === "native_compaction" && e.action === "adopt")).toBe(true);
    const diagnostic = events.find(
      (e) => e.type === "compaction_diagnostic" && e.implementation === "provider-native" && e.trigger === "manual",
    ) as { tokensBefore?: number; tokensAfter?: number } | undefined;
    expect(diagnostic?.tokensBefore).toBeGreaterThan(0);
    expect(diagnostic?.tokensAfter).toBeGreaterThan(0);

    const report = await session.compaction.contextReport();
    expect(report.nativeCompaction?.coversMessages).toBe(window!.coversMessages);
    expect(report.byCategory.some((c) => c.category === "native_compaction")).toBe(true);

    await session.lifecycle.dispose();
    session = undefined;
    const reopenedProvider = new NativeProvider({ compactOnFirst: false });
    session = await makeSession(reopenedProvider, { nativeCompaction: true }, "native_explicit_reload");
    const restored = (session as unknown as { compactionState: CompactionState }).compactionState.nativeWindow();
    expect(restored?.items).toEqual(window!.items);
    await promptAndWait(session, "second");
    expect(reopenedProvider.calls[0]?.nativePrefix).toEqual({ coversMessages: window!.coversMessages, items: window!.items });
  }, 30_000);

  it("runs background native compaction past the soft trigger and persists the window", async () => {
    const provider = new NativeProvider({ compactOnFirst: false, replyText: "word ".repeat(12_000) });
    session = await makeSession(provider, {
      nativeCompaction: true,
      autoCompact: true,
      contextWindow: 20_000,
      compactionThreshold: 0.9,
    });
    await promptAndWait(session, "big reply");
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && provider.compactCalls.length === 0) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(provider.compactCalls.length).toBeGreaterThan(0);
    const state = (session as unknown as { compactionState: CompactionState }).compactionState;
    const deadlineIdle = Date.now() + 5_000;
    while (Date.now() < deadlineIdle && (state.inFlight() || state.nativeWindow() === null)) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const events = await waitForPersisted(
      session,
      (list) =>
        list.some((e) => e.type === "native_compaction" && e.action === "adopt") &&
        list.some((e) => e.type === "compaction_diagnostic" && e.trigger === "precompute"),
    );
    expect(events.some((e) => e.type === "native_compaction" && e.action === "adopt")).toBe(true);
    const diagnostic = events.find((e) => e.type === "compaction_diagnostic" && e.trigger === "precompute");
    expect(diagnostic).toMatchObject({ phase: "summarize", implementation: "provider-native" });
    expect(state.nativeWindow()?.items).toHaveLength(1);

    // The adopted window replaces the covered prefix on the wire: the local
    // full-log estimate must not re-trigger background compaction every turn.
    const callsAfterAdoption = provider.compactCalls.length;
    await session.precomputeCompaction();
    expect(provider.compactCalls.length).toBe(callsAfterAdoption);
  }, 30_000);

  it("retries an oversized native compaction request with trimmed wire messages", async () => {
    const provider = new NativeProvider({
      compactOnFirst: false,
      rejectFirstCompact: true,
      replyText: "word ".repeat(8_000),
    });
    session = await makeSession(provider, {
      nativeCompaction: true,
      autoCompact: false,
      contextWindow: 100_000,
    });
    await promptAndWait(session, "big reply");
    await session.compaction.compact();
    expect(provider.compactCalls).toHaveLength(2);
    const retryPayload = JSON.stringify(provider.compactCalls[1]!.messages);
    expect(retryPayload).toContain("trimmed for native compaction");
    expect(retryPayload.length).toBeLessThan(JSON.stringify(provider.compactCalls[0]!.messages).length);
    const events = await waitForPersisted(
      session,
      (list) =>
        list.some((e) => e.type === "native_compaction" && e.action === "adopt") &&
        list.some((e) => e.type === "compaction_diagnostic" && e.implementation === "provider-native" && e.trigger === "manual"),
    );
    const diagnostic = events.find(
      (e) => e.type === "compaction_diagnostic" && e.implementation === "provider-native" && e.trigger === "manual",
    );
    expect(diagnostic).toMatchObject({ phase: "summarize" });
    expect((diagnostic as { reason?: string }).reason).toContain("pre-trimmed at level");
    expect((diagnostic as { usage?: unknown }).usage).toEqual({ input: 321, output: 45, costUSD: 0.0012 });
    expect((diagnostic as { model?: string }).model).toBe("gpt-x");
    const usageRows = events.filter((e) => e.type === "usage" && (e as { auxiliary?: string }).auxiliary === "compaction");
    expect(usageRows).toHaveLength(1);
    expect((usageRows[0] as { usage?: unknown }).usage).toEqual({ input: 321, output: 45, costUSD: 0.0012 });
    expect(session.getUsage().input).toBeGreaterThanOrEqual(321);
  }, 30_000);

  it("runs native compaction for the prompt-boundary usage-pressure guard", async () => {
    const provider = new NativeProvider({ compactOnFirst: false, replyText: "word ".repeat(18_000) });
    session = await makeSession(provider, {
      nativeCompaction: true,
      autoCompact: true,
      contextWindow: 12_000,
      compactionThreshold: 0.9,
    });
    // Disable the turn-finalize background path so the prompt-boundary guard
    // itself is exercised.
    (session as unknown as { precomputeFailures: number }).precomputeFailures = 2;
    await promptAndWait(session, "big reply");
    await session.ensureContextUnderWindow();
    expect(provider.compactCalls.length).toBeGreaterThan(0);
    const state = (session as unknown as { compactionState: CompactionState }).compactionState;
    expect(state.nativeWindow()).not.toBeNull();
    const events = await waitForPersisted(session, (list) =>
      list.some(
        (e) => e.type === "compaction_diagnostic" && e.trigger === "usage-pressure" && e.implementation === "provider-native",
      ),
    );
    const diagnostic = events.find(
      (e) => e.type === "compaction_diagnostic" && e.trigger === "usage-pressure" && e.implementation === "provider-native",
    );
    expect(diagnostic).toMatchObject({ phase: "summarize" });
  }, 30_000);

  it("does not block the prompt boundary on an in-flight background native compaction below pressure", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider = new NativeProvider({
      compactOnFirst: false,
      replyText: "word ".repeat(12_000),
      compactGate: gate,
    });
    session = await makeSession(provider, {
      nativeCompaction: true,
      autoCompact: true,
      contextWindow: 20_000,
      compactionThreshold: 0.9,
    });
    await promptAndWait(session, "big reply");
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && provider.compactCalls.length === 0) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(provider.compactCalls.length).toBeGreaterThan(0);
    let ensured = false;
    const ensure = session.ensureContextUnderWindow().then(() => {
      ensured = true;
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(ensured).toBe(true);
    release();
    await ensure;
  }, 30_000);

  it("waits for an in-flight background native compaction once the prompt boundary is under pressure", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider = new NativeProvider({
      compactOnFirst: false,
      replyText: "word ".repeat(120_700),
      compactGate: gate,
    });
    session = await makeSession(provider, {
      nativeCompaction: true,
      autoCompact: true,
      contextWindow: 100_000,
      compactionThreshold: 0.99,
    });
    await promptAndWait(session, "big reply");
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && provider.compactCalls.length === 0) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(provider.compactCalls.length).toBeGreaterThan(0);
    let ensured = false;
    const ensure = session.ensureContextUnderWindow().then(() => {
      ensured = true;
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(ensured).toBe(false);
    release();
    await ensure;
    expect(ensured).toBe(true);
    expect((session as unknown as { compactionState: CompactionState }).compactionState.nativeWindow()).not.toBeNull();
  }, 30_000);

  it("validates adoption payloads and coverage before storing a window", () => {
    const state = new CompactionState();
    expect(adoptNativeCompactionWindow(state, ITEM, 3, "id")).toMatchObject({ ok: true });
    expect(state.nativeWindow()).toMatchObject({ coversMessages: 3, items: [ITEM], identity: "id" });
    expect(adoptNativeCompactionWindow(state, ITEM, 0, "id")).toEqual({ ok: false, reason: "invalid-coverage" });
    expect(adoptNativeCompactionWindow(state, { type: "compaction", id: "cmp_bad" }, 4, "id")).toEqual({
      ok: false,
      reason: "invalid-item",
    });
    // A rejected item leaves the previously valid window untouched.
    expect(state.nativeWindow()).toMatchObject({ coversMessages: 3, items: [ITEM] });
  });
});

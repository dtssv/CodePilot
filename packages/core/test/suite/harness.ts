// Behavior-level session harness: boots a real Session against a temp cwd
// with a scripted provider, drives prompt() turns, and exposes the session's
// own event log plus the provider's captured wire requests for assertions.
// Nothing about the machinery under test is mocked — only the model is
// scripted.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "../../src/session/session.js";
import type { Event } from "../../src/types.js";
import { FauxProvider, type FauxStep } from "./fauxProvider.js";

export interface Harness {
  readonly session: Session;
  readonly provider: FauxProvider;
  readonly dir: string;
  /** Live event log — everything the session emitted so far, in order. */
  events(): Event[];
  /** Text of every user-role message in the event log. */
  userTexts(): string[];
  /** Text of every assistant-role message in the event log. */
  assistantTexts(): string[];
  /** Drive one user turn to completion. Queued admissions resolve at
   * admission — use waitFor to observe their later execution. */
  prompt(text: string, opts?: { delivery?: "auto" | "queue" | "steer" }): Promise<void>;
  /** Poll the event log until pred holds or the deadline passes. Drained
   * followups and background work settle asynchronously — assertions about
   * them go through here, never through fixed sleeps. */
  waitFor(pred: () => boolean, timeoutMs?: number): Promise<void>;
  dispose(): Promise<void>;
}

function messageText(e: Event): string {
  if (e.type !== "message") return "";
  const content = (e as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c): c is { type: "text"; text: string } => (c as { type?: string }).type === "text")
    .map((c) => c.text)
    .join("\n");
}

export async function bootHarness(
  steps: FauxStep[],
  opts?: { configOverrides?: Record<string, unknown> },
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "cp-suite-"));
  const provider = new FauxProvider(steps);
  const session = new Session(`suite_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, {
    cwd: dir,
    config: {
      provider: "openai",
      model: "faux",
      apiKey: "x",
      permissionMode: "yolo",
      sandbox: { mode: "off" },
      autoCompact: false,
      maxRetries: 0,
      retryAbortOnDelayMs: 1,
      contextWindow: 200_000,
      smallModel: "faux-small",
      ...opts?.configOverrides,
    } as never,
    model: "faux-main",
    provider,
    pluginRuntimes: false,
  });
  await session.lifecycle.init();
  // Pre-seed a title: generation would otherwise consume an aux call inside
  // the first prompt. Hermetic either way, but deterministic beats quiet.
  await session.meta.setTitle("suite");
  const collected: Event[] = [];
  session.subscribe((e) => void collected.push(e));
  let disposed = false;
  return {
    session,
    provider,
    dir,
    events: () => [...collected],
    userTexts: () =>
      collected
        .filter((e) => e.type === "message" && (e as { role?: string }).role === "user")
        .map(messageText)
        .filter(Boolean),
    assistantTexts: () =>
      collected
        .filter((e) => e.type === "message" && (e as { role?: string }).role === "assistant")
        .map(messageText)
        .filter(Boolean),
    prompt: async (text, opts) => {
      await session.turns.prompt(text, undefined, undefined, opts ? { delivery: opts.delivery } : undefined);
    },
    waitFor: async (pred, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error("waitFor deadline exceeded");
        await new Promise((r) => setTimeout(r, 20));
      }
    },
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      await session.lifecycle.dispose().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

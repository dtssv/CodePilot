// Summary-failure attribution end to end: a small-model failure is never a
// silent hard-trim. Proactive compactions abort retryably; forced
// compactions degrade visibly. Either way the operator and the transcript
// carry the evidence.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession, getSessionsDir } from "@codepilot/session/session.js";
import type { Event } from "../src/types.js";

let workDir: string;
beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "cp-sumfail-"));
});
afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function stubSummariser500(): void {
  vi.stubGlobal("fetch", async () => new Response("upstream broken", { status: 401 }));
}

function seedHistory(id: string): void {
  const lines: string[] = [];
  for (let i = 0; i < 30; i++) {
    lines.push(
      JSON.stringify({
        type: "message",
        id: `u${i}`,
        role: "user",
        content: [{ type: "text", text: `turn ${i} ${"word ".repeat(50)}` }],
      }),
    );
    lines.push(
      JSON.stringify({
        type: "message",
        id: `a${i}`,
        role: "assistant",
        content: [{ type: "text", text: `answer ${i} ${"word ".repeat(50)}` }],
      }),
    );
  }
  const dir = getSessionsDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.jsonl`), `${lines.join("\n")}\n`, "utf-8");
}

async function makeSession(id: string) {
  return createSession({
    cwd: workDir,
    sessionId: id,
    config: {
      provider: "openai",
      apiKey: "k",
      baseURL: "https://example.com/v1",
      model: "gpt-4o",
      smallModel: "gpt-4o-mini",
      maxTokens: 256,
      contextWindow: 400,
      compactionThreshold: 0.5,
      autoCompactMaxConsecutiveFailures: 99,
      maxRetries: 1,
    },
  });
}

describe("compaction summary-failure attribution", () => {
  it("proactive compaction aborts retryably: evidence surfaced, history untouched, breaker fed", async () => {
    stubSummariser500();
    seedHistory("sumfail-auto");
    const session = await makeSession("sumfail-auto");
    const errors: Event[] = [];
    session.subscribe((e) => {
      if (e.type === "error") errors.push(e);
    });
    const internal = session as unknown as {
      maybeCompact: (o?: { force?: boolean }) => Promise<void>;
      events: Event[];
      compactionState: { failStreak(): number };
    };

    const before = internal.events.length;
    await internal.maybeCompact();

    // Evidence surfaced with the retry semantics in the message.
    const surfaced = errors.find((e) => e.type === "error" && e.message.includes("nothing was applied"));
    expect(surfaced).toBeTruthy();
    // History untouched: no compaction event, event count grew only by the
    // surfaced error plus its structured diagnostic.
    expect(internal.events.some((e) => e.type === "compaction")).toBe(false);
    expect(internal.events.length).toBe(before + 2);
    // The failure feeds the breaker like any failed compaction.
    expect(internal.compactionState.failStreak()).toBe(1);
    // The evidence is durable, not just a live notice.
    expect(internal.events.some((e) => e.type === "error" && e.message.includes("nothing was applied"))).toBe(true);
    // The durable frame is structured enough to query without parsing the
    // user-facing error sentence.
    const diagnostic = internal.events.find((e) => (e as { type: string }).type === "compaction_diagnostic") as unknown as
      | {
          trigger?: string;
          phase?: string;
          implementation?: string;
          reason?: string;
          tokensBefore?: number;
          tokensAfter?: number;
          summaryFailure?: { outcome?: string; detail?: string };
        }
      | undefined;
    expect(diagnostic).toMatchObject({
      trigger: "auto",
      phase: "summarize",
      implementation: "local-summary",
      summaryFailure: { outcome: "aborted" },
    });
    expect(diagnostic?.reason).toContain("summary error");
    expect(diagnostic?.tokensBefore).toBeGreaterThan(0);
    expect(diagnostic?.tokensAfter).toBe(diagnostic?.tokensBefore);
  });

  it("forced compaction falls back to hard trim and surfaces the degradation", async () => {
    stubSummariser500();
    seedHistory("sumfail-force");
    const session = await makeSession("sumfail-force");
    const errors: Event[] = [];
    session.subscribe((e) => {
      if (e.type === "error") errors.push(e);
    });
    const internal = session as unknown as {
      maybeCompact: (o?: { force?: boolean }) => Promise<void>;
      events: Event[];
    };

    await internal.maybeCompact({ force: true });

    const surfaced = errors.find((e) => e.type === "error" && e.message.includes('level "hard-trim"'));
    expect(surfaced).toBeTruthy();
    // Degraded but unstuck: the transcript did shrink (hard trim applied).
    expect(internal.events.length).toBeLessThan(60);
  });

  it("forced compaction that changed nothing does not claim history was cut", async () => {
    vi.stubGlobal("fetch", async () => {
      const sse = ['data: {"choices":[{"delta":{"content":"unstructured handoff without the required sections"}}]}\n\n', "data: [DONE]\n\n"].join("");
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    const id = "sumfail-force-noop";
    const dir = getSessionsDir();
    mkdirSync(dir, { recursive: true });
    const lines: string[] = [];
    // Longer than the 8k keep-recent floor so summarisation is due, but well
    // under the forced shrink target of a 200k window, so a failed summary
    // leaves the original turns in place.
    for (let i = 0; i < 40; i++) {
      lines.push(
        JSON.stringify({
          type: "message",
          id: `u${i}`,
          role: "user",
          content: [{ type: "text", text: `turn ${i} ${"word ".repeat(80)}` }],
        }),
      );
      lines.push(
        JSON.stringify({
          type: "message",
          id: `a${i}`,
          role: "assistant",
          content: [{ type: "text", text: `answer ${i} ${"word ".repeat(80)}` }],
        }),
      );
    }
    writeFileSync(join(dir, `${id}.jsonl`), `${lines.join("\n")}\n`, "utf-8");
    const session = await createSession({
      cwd: workDir,
      sessionId: id,
      config: {
        provider: "openai",
        apiKey: "k",
        baseURL: "https://example.com/v1",
        model: "gpt-4o",
        smallModel: "gpt-4o-mini",
        maxTokens: 256,
        contextWindow: 200_000,
        compactionThreshold: 0.5,
        autoCompactMaxConsecutiveFailures: 99,
        maxRetries: 1,
      },
    });
    const errors: Event[] = [];
    session.subscribe((e) => {
      if (e.type === "error") errors.push(e);
    });
    const internal = session as unknown as {
      maybeCompact: (o?: { force?: boolean }) => Promise<void>;
      events: Event[];
    };
    const before = internal.events.filter((e) => e.type === "message").map((e) => (e as { id: string }).id);

    await internal.maybeCompact({ force: true });

    const after = internal.events.filter((e) => e.type === "message").map((e) => (e as { id: string }).id);
    expect(after).toEqual(before);
    expect(internal.events.some((e) => e.type === "compaction")).toBe(false);
    expect(errors.some((e) => e.type === "error" && /history was cut/i.test(e.message))).toBe(false);
    await session.lifecycle.dispose();
  });
});

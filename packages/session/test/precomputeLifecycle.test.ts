import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSession, getSessionsDir } from "../src/session.js";

const tempHome = process.env.HOME ?? tmpdir();

const SUMMARY_SSE =
  'data: {"choices":[{"delta":{"content":"## Goals\\n- x\\n\\n## Concepts\\n- (none)\\n\\n## Key files\\n- (none)\\n\\n## Errors\\n- (none)\\n\\n## Done\\n- (none)\\n\\n## Pending\\n- (none)\\n\\n## Current\\n- (none)\\n\\n## Up next\\n- (none)\\n\\n## Critical\\n- (none)"}}]}\n\n';

function sseResponse(body: string, status = 200): Response {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(body));
        c.enqueue(enc.encode("data: [DONE]\n\n"));
        c.close();
      },
    }),
    { status, headers: { "content-type": "text/event-stream" } },
  );
}

const WORDS =
  "the quick brown fox jumps over lazy dog alpha beta gamma delta epsilon zeta function return const value error retry commit branch diff patch index token window budget".split(
    " ",
  );
function para(seed: number, n: number): string {
  return Array.from({ length: n }, (_, i) => WORDS[(seed * 7 + i * 13) % WORDS.length]).join(" ");
}

function seedHistory(id: string, turns: number): void {
  const lines: string[] = [];
  for (let i = 0; i < turns; i++) {
    lines.push(
      JSON.stringify({
        type: "message",
        id: `u${i}`,
        role: "user",
        content: [{ type: "text", text: para(i, 120) }],
      }),
    );
    lines.push(
      JSON.stringify({
        type: "message",
        id: `a${i}`,
        role: "assistant",
        content: [{ type: "text", text: para(i + 100, 120) }],
      }),
    );
  }
  mkdirSync(getSessionsDir(), { recursive: true });
  writeFileSync(join(getSessionsDir(), `${id}.jsonl`), `${lines.join("\n")}\n`, "utf-8");
}

type Internals = {
  precomputeCompaction: () => Promise<void>;
  compactionState: {
    precompact(): null | {
      fingerprint: string;
      result: unknown;
      cutoff: number | undefined;
      preLen: number;
      prefixHash: string;
      replacement: unknown[];
    };
    setPrecompact(value: {
      fingerprint: string;
      result: unknown;
      cutoff: number | undefined;
      preLen: number;
      prefixHash: string;
      replacement: unknown[];
    }): void;
  };
  precomputeFailures: number;
  events: readonly unknown[];
};

/** Window geometry: seeds must land inside [softTrigger, hardTrigger) so the
 * precompute gate opens. */
async function makeSession(id: string, workDir: string) {
  const probe = await createSession({
    cwd: workDir,
    sessionId: id,
    config: {
      provider: "openai",
      apiKey: "k",
      baseURL: "https://example.com/v1",
      model: "gpt-4o",
    },
  });
  const { estimateEventTokens } = await import("@codepilot/context/compaction.js");
  const { estimateTokens } = await import("@codepilot/context/tokens.js");
  const histTokens = estimateEventTokens(probe.history.getHistory(), estimateTokens);
  // Reserve is typical output need (8192), not maxTokens. Size the window so
  // history sits just under the hard trigger and inside the soft band.
  const hardTrigger = histTokens + 512;
  const window = hardTrigger + 8_192;
  const session = await createSession({
    cwd: workDir,
    sessionId: id,
    config: {
      provider: "openai",
      apiKey: "k",
      baseURL: "https://example.com/v1",
      model: "gpt-4o",
      smallModel: "gpt-4o-mini",
      maxTokens: 1024,
      contextWindow: window,
      compactionThreshold: 0.92,
    },
  });
  return { session, hardTrigger };
}

describe("precompute lifecycle guards", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "work-"));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("caps background precompute attempts at PRECOMPUTE_MAX_FAILURES on persistent failure", async () => {
    let summariserCalls = 0;
    vi.stubGlobal("fetch", async () => {
      summariserCalls++;
      return sseResponse("data: {}\n\n", 400);
    });

    const id = "precompute-failure-cap";
    seedHistory(id, 60);
    const { session } = await makeSession(id, workDir);
    const internal = session as unknown as Internals;

    await internal.precomputeCompaction();
    await internal.precomputeCompaction();
    expect(summariserCalls).toBe(2);
    expect(internal.precomputeFailures).toBe(2);

    const diagnostics = internal.events.filter((e) => (e as { type?: string }).type === "compaction_diagnostic") as Array<{
      trigger?: string;
      phase?: string;
      implementation?: string;
      cachePreserved?: boolean;
      tokensBefore?: number;
      tokensAfter?: number;
      summaryFailure?: { outcome?: string };
    }>;
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics[0]).toMatchObject({
      trigger: "precompute",
      phase: "summarize",
      implementation: "local-summary",
      cachePreserved: true,
      summaryFailure: { outcome: "hard-trim-fallback" },
    });
    expect(diagnostics[0]?.tokensBefore).toBeGreaterThan(0);
    expect(diagnostics[0]?.tokensAfter).toBe(diagnostics[0]?.tokensBefore);

    // Third pass: the cap blocks before the small model is even consulted.
    await internal.precomputeCompaction();
    expect(summariserCalls).toBe(2);
  });

  it("waits for an in-flight local background summary and reuses it instead of duplicating", async () => {
    let summariserCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal("fetch", async () => {
      summariserCalls++;
      await gate;
      return sseResponse(SUMMARY_SSE);
    });

    const id = "precompute-inflight-reuse";
    seedHistory(id, 60);
    const { session } = await makeSession(id, workDir);
    const internal = session as unknown as Internals;

    const precompute = internal.precomputeCompaction();
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && summariserCalls === 0) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(summariserCalls).toBe(1);
    const compacting = session.maybeCompact({ force: true });
    await new Promise((r) => setTimeout(r, 50));
    // The foreground path is waiting on the in-flight background summary.
    expect(summariserCalls).toBe(1);
    release();
    await Promise.all([precompute, compacting]);
    expect(summariserCalls).toBe(1);
  });

  it("refreshes a held precompact only once the verbatim tail outgrows the tail share", async () => {
    let summariserCalls = 0;
    vi.stubGlobal("fetch", async () => {
      summariserCalls++;
      return sseResponse(SUMMARY_SSE);
    });

    const id = "precompute-tail-share";
    seedHistory(id, 60);
    const { session } = await makeSession(id, workDir);
    const internal = session as unknown as Internals;

    // First pass stages a held result.
    await internal.precomputeCompaction();
    expect(summariserCalls).toBe(1);
    const held = internal.compactionState.precompact();
    expect(held).not.toBeNull();
    expect(held!.cutoff).toBeDefined();
    expect(internal.precomputeFailures).toBe(0);

    // Tail unchanged: a second pass must not spend the small model.
    await internal.precomputeCompaction();
    expect(summariserCalls).toBe(1);

    // Grow the verbatim tail past the staged size and the trigger share —
    // the held summary is stale and must be dropped for a fresh anchor.
    const live = internal.events as Array<{
      type: string;
      id: string;
      role: string;
      content: Array<{ type: string; text: string }>;
    }>;
    live.push({
      type: "message",
      id: "u-grow",
      role: "user",
      content: [{ type: "text", text: para(999, 8) }],
    });
    await internal.precomputeCompaction();
    expect(summariserCalls).toBe(2);
  });
});

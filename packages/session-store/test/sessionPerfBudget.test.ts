// Performance budgets for session IO. Budgets are deliberately
// generous (roughly 5–10x a quiet dev machine) — they exist to catch
// algorithmic regressions (a quadratic merge, accidental per-line re-reads),
// not micro-performance noise, and the margin absorbs shared-runner variance.
// When one of these fires, the first question is "what complexity changed",
// not "is the runner slow".

import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { brotliCompressSync } from "node:zlib";
import { loadSessionEventsSync } from "@codepilot/session-store/forkChain.js";

/** Realistic mixed session: small text events, medium tool calls, and a
 * sprinkling of multi-KB tool results — sized from what real logs carry. */
function synthesizeSession(events: number): string {
  const lines: string[] = [];
  for (let i = 0; i < events; i++) {
    const nodeId = `n${i}`;
    if (i % 10 === 0) {
      lines.push(
        JSON.stringify({
          type: "message",
          role: "user",
          nodeId,
          content: `turn ${i}: please refactor the parser and add tests for the edge cases`,
          ts: 1700000000000 + i,
        }),
      );
    } else if (i % 10 === 5) {
      lines.push(
        JSON.stringify({
          type: "tool_result",
          nodeId,
          toolName: "read_file",
          content: "x".repeat(2048),
          ts: 1700000000000 + i,
        }),
      );
    } else {
      lines.push(
        JSON.stringify({
          type: "message",
          role: "assistant",
          nodeId,
          content: `working on step ${i} — examining the code and applying the change`,
          ts: 1700000000000 + i,
        }),
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

function withSession<T>(events: number, compressed: boolean, fn: (dir: string, id: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "perfbench-"));
  const id = "sess-perf";
  const text = synthesizeSession(events);
  if (compressed) {
    writeFileSync(join(dir, `${id}.jsonl.br`), brotliCompressSync(Buffer.from(text, "utf-8")));
  } else {
    writeFileSync(join(dir, `${id}.jsonl`), text);
  }
  try {
    return fn(dir, id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function timeIt(fn: () => void): number {
  const start = performance.now();
  fn();
  return performance.now() - start;
}

describe("session IO performance budgets", () => {
  it("10k-event session loads well under budget (parse + branch path)", () => {
    const { ms, count } = withSession(10_000, false, (dir, id) => {
      let count = 0;
      const ms = timeIt(() => {
        count = loadSessionEventsSync(dir, id).length;
      });
      return { ms, count };
    });
    expect(count).toBe(10_000);
    // Quiet-machine observation is in the low hundreds of ms; an O(n²)
    // regression in tree/path construction multiplies that by orders of
    // magnitude. 5s is far above noise, far below any quadratic accident.
    expect(ms).toBeLessThan(5_000);
  });

  it("compressed cold-read of a 10k-event session stays under budget", () => {
    const { ms, count } = withSession(10_000, true, (dir, id) => {
      let count = 0;
      const ms = timeIt(() => {
        count = loadSessionEventsSync(dir, id).length;
      });
      return { ms, count };
    });
    expect(count).toBe(10_000);
    expect(ms).toBeLessThan(6_000);
  });

  it("repeat loads scale linearly-ish (no accidental quadratic in size)", () => {
    // 2k vs 8k: a linear pipeline grows roughly with size; a quadratic one
    // grows ~16x. Require the ratio to stay well under the quadratic signal.
    const small = withSession(2_000, false, (dir, id) => {
      let ms = 0;
      ms = timeIt(() => loadSessionEventsSync(dir, id));
      return ms;
    });
    const large = withSession(8_000, false, (dir, id) => {
      let ms = 0;
      ms = timeIt(() => loadSessionEventsSync(dir, id));
      return ms;
    });
    // Floor the small measurement: near-zero timings make ratios meaningless.
    const floorSmall = Math.max(small, 20);
    expect(large / floorSmall).toBeLessThan(10);
  });
});

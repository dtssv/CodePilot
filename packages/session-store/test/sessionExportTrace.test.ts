// `--format trace` export: the per-session local JSON trace bundle — offline
// diagnostic artifact projected from the authoritative JSONL. Content-free
// by design (timing/structure/metrics only), rebuildable at any time.

import { mkdirSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SESSIONS_DIR } from "../src/paths.js";
import { exportSession } from "../src/sessionIo.js";

function writeSession(id: string, events: unknown[]): void {
  mkdirSync(SESSIONS_DIR, { recursive: true });
  writeFileSync(`${SESSIONS_DIR}/${id}.jsonl`, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf-8");
}

describe("exportSession trace format", () => {
  it("projects the transcript into a content-free trace bundle", async () => {
    const id = `trace-test-${Date.now()}`;
    writeSession(id, [
      {
        type: "message",
        role: "user",
        content: [{ type: "text", text: "secret body" }],
        ts: 1000,
      },
      { type: "tool_started", toolCallId: "c1", name: "bash", ts: 1100 },
      {
        type: "tool_result",
        toolCallId: "c1",
        name: "bash",
        isError: false,
        ts: 1400,
      },
      { type: "message", role: "assistant", content: [], ts: 1500 },
      {
        type: "attempt",
        turn: 1,
        attemptIndex: 0,
        outcome: "retry",
        failureKind: "timeout",
        ts: 1200,
      },
    ]);
    const out = await exportSession(id, "trace");
    const bundle = JSON.parse(out);
    expect(bundle.format).toBe("codepilot-trace/1");
    expect(bundle.spans).toHaveLength(1);
    expect(bundle.spans[0]).toMatchObject({
      name: "bash",
      durationMs: 300,
      outcome: "ok",
    });
    expect(bundle.attempts).toHaveLength(1);
    expect(bundle.metrics.counters["codepilot.turns"]).toBe(1);
    expect(out).not.toContain("secret body");
  });
});

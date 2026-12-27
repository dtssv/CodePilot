// Precision/recall/false-recall evaluation of the deterministic local recall
// path (recallMax >= corpus size): production filters candidates with
// candidateOverlapsQuery and never calls a selector model.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ChatProvider, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { afterEach, describe, expect, it } from "vitest";
import { autoMemoryDir } from "../src/autoMemory.ts";
import { recallRelevantMemoriesDetailed } from "../src/memoryRecall.ts";

const NOTES: Record<string, string> = {
  "testing.md": "- [project] run tests with pnpm test",
  "style.md": "- [project] two-space indent via biome",
  "deploy.md": "- [project] production deploy workflow triggers on v-tag",
  "db.md": "- [project] postgres migrations live in db/migrations",
  "api.md": "- [project] REST endpoints under /v1",
  "security.md": "- [project] sandbox confines writes and secrets are redacted",
};
const CASES: Array<{ query: string; expected: string[] }> = [
  { query: "run tests with pnpm", expected: ["testing.md"] },
  { query: "postgres migrations", expected: ["db.md"] },
  { query: "production deploy workflow", expected: ["deploy.md"] },
  { query: "sandbox secret redaction", expected: ["security.md"] },
  { query: "astronomy telescope orbit", expected: [] },
];

const unusedSelector: ChatProvider = {
  name: "unused",
  defaultModel: "mock",
  smallModel: "mock",
  // biome-ignore lint/correctness/useYield: assertion provider must fail if called
  async *stream(): AsyncIterable<StreamEvent> {
    throw new Error("local recall path should not call the selector model");
  },
};

describe("memory recall deterministic-path accuracy", () => {
  let root: string | undefined;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  it("reports precision/recall and zero false recall on a labeled corpus", async () => {
    root = mkdtempSync(join(tmpdir(), "mem-recall-eval-"));
    const cwd = "/repo/mem-eval";
    const dir = autoMemoryDir(cwd, root);
    mkdirSync(dir, { recursive: true });
    for (const [name, body] of Object.entries(NOTES)) writeFileSync(join(dir, name), body, "utf-8");
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let falseRecallQueries = 0;
    for (const item of CASES) {
      const result = await recallRelevantMemoriesDetailed({
        provider: unusedSelector,
        cwd,
        query: item.query,
        rootDir: root,
        recallMax: 10,
        maxUnusedDays: 0,
      });
      const selected = result?.block ? [...result.block.matchAll(/^## (.+)$/gm)].map((m) => basename(m[1]!.trim())) : [];
      const expected = new Set(item.expected);
      for (const note of Object.keys(NOTES)) {
        const predicted = selected.includes(note);
        const actual = expected.has(note);
        if (predicted && actual) tp++;
        else if (predicted && !actual) fp++;
        else if (!predicted && actual) fn++;
      }
      if (expected.size === 0 && selected.length > 0) falseRecallQueries++;
    }
    const precision = tp / Math.max(1, tp + fp);
    const recall = tp / Math.max(1, tp + fn);
    expect(tp).toBe(4);
    expect(fp).toBe(0);
    expect(fn).toBe(0);
    expect(falseRecallQueries).toBe(0);
    expect(precision).toBe(1);
    expect(recall).toBe(1);
  });
});

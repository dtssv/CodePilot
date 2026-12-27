/** Offline memory-recall precision/recall eval over the real selection path. */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ChatProvider, StreamEvent } from "@codepilot/core";
import { autoMemoryDir } from "@codepilot/memory/autoMemory.js";
import { recallRelevantMemoriesDetailed } from "@codepilot/memory/memoryRecall.js";
import { type ClassificationMetrics, classificationMetrics, roundMetric } from "./metrics.js";
import { createTempWorkspace } from "./workspace.js";

type StreamOptions = Parameters<ChatProvider["stream"]>[0];

export interface MemoryNoteFixture {
  file: string;
  body: string;
}

export interface MemoryQueryCase {
  query: string;
  expected: string[];
}

export const MEMORY_RECALL_NOTES: readonly MemoryNoteFixture[] = [
  { file: "testing.md", body: "- [project] run the test suite with pnpm test; vitest filters by package\n" },
  { file: "style.md", body: "- [project] use two-space indentation; biome formats TypeScript\n" },
  { file: "deploy.md", body: "- [project] production releases ship through the GitHub Actions workflow; a v-tag triggers deploy\n" },
  { file: "database.md", body: "- [project] postgres migrations live in db/migrations; run pnpm migrate\n" },
  { file: "api.md", body: "- [project] REST endpoints live under /v1 and authenticate with bearer tokens\n" },
  { file: "frontend.md", body: "- [project] the React web client lives in apps/web with reducer state\n" },
  { file: "security.md", body: "- [project] the OS sandbox confines writes; secrets are redacted; project trust gates files\n" },
  { file: "performance.md", body: "- [project] benchmark hot paths with scripts/bench and inspect cache hit ratio\n" },
  { file: "memory.md", body: "- [project] memory topic notes live under ~/.codepilot/memory and load on demand\n" },
  { file: "onboarding.md", body: "- [project] new contributors run corepack pnpm install as setup before opening a PR\n" },
];

export const MEMORY_RECALL_QUERIES: readonly MemoryQueryCase[] = [
  { query: "how do I run the test suite", expected: ["testing.md"] },
  { query: "which database migrations command", expected: ["database.md"] },
  { query: "where do API endpoints live", expected: ["api.md"] },
  { query: "how are production releases deployed", expected: ["deploy.md"] },
  { query: "formatting rules for indentation", expected: ["style.md"] },
  { query: "how to benchmark performance", expected: ["performance.md"] },
  { query: "project trust and secret redaction", expected: ["security.md"] },
  { query: "new contributor setup instructions", expected: ["onboarding.md"] },
  { query: "where are memory topic notes stored", expected: ["memory.md"] },
  { query: "run tests and format code", expected: ["testing.md", "style.md"] },
  { query: "astronomy telescope orbit", expected: [] },
  { query: "unrelated bakery recipe", expected: [] },
];

export interface MemoryQueryResult {
  query: string;
  expected: string[];
  selected: string[];
  missing: string[];
  unexpected: string[];
}

export interface MemoryRecallModeResult {
  mode: string;
  description: string;
  providerCalls: number;
  pairMetrics: ClassificationMetrics;
  exactMatchQueries: number;
  queryCount: number;
  falseRecallQueries: Array<{ query: string; selected: string[] }>;
  falsePositivePairs: number;
  queries: MemoryQueryResult[];
}

function selectedFilesFromBlock(block: string | null): string[] {
  if (!block) return [];
  const files: string[] = [];
  for (const match of block.matchAll(/^## (.+)$/gm)) {
    files.push(path.basename(match[1]!.trim()));
  }
  return [...new Set(files)].sort();
}

class CountingEmptyProvider implements ChatProvider {
  readonly name = "counting-empty";
  readonly defaultModel = "mock-model";
  readonly smallModel = "mock-model";
  calls = 0;

  async *stream(): AsyncIterable<StreamEvent> {
    this.calls += 1;
    yield { kind: "text_delta", messageId: "empty", text: "[]" };
    yield { kind: "done", finishReason: "stop" };
  }
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/)
    .filter((t) => t.length >= 2);
}

/** Deterministic BM25 ranker that reads only the QUERY + INDEX the production
 * selector sends to its small model. It is a scripted proxy for selector
 * plumbing, not a claim about production model quality. */
class Bm25SelectorProvider implements ChatProvider {
  readonly name = "scripted-bm25";
  readonly defaultModel = "mock-model";
  readonly smallModel = "mock-model";
  calls = 0;

  async *stream(opts: StreamOptions): AsyncIterable<StreamEvent> {
    this.calls += 1;
    const text = opts.messages.flatMap((m) => m.content.flatMap((b) => (b.type === "text" ? [b.text] : []))).join("\n");
    const queryRaw = /QUERY:\n([\s\S]*?)\n\nINDEX:\n/.exec(text)?.[1] ?? "";
    const indexRaw = /\n\nINDEX:\n([\s\S]*)$/.exec(text)?.[1] ?? "";
    const docs = indexRaw
      .split("\n")
      .map((line) => /^- (.+?) — (.*)$/.exec(line))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => ({ path: m[1]!, text: `${m[1]!} ${m[2]!}` }));
    const qTokens = tokenize(queryRaw);
    const k1 = 1.2;
    const b = 0.75;
    const avgLen = docs.reduce((sum, d) => sum + tokenize(d.text).length, 0) / Math.max(1, docs.length);
    const scored = docs
      .map((doc) => {
        const tokens = tokenize(doc.text);
        const tf = new Map<string, number>();
        for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
        let score = 0;
        for (const q of qTokens) {
          const f = tf.get(q) ?? 0;
          if (f === 0) continue;
          const df = docs.filter((d) => tokenize(d.text).includes(q)).length;
          const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
          score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * tokens.length) / Math.max(1, avgLen))));
        }
        return { path: doc.path, score };
      })
      .filter((d) => d.score > 0)
      .sort((a, c) => c.score - a.score || a.path.localeCompare(c.path));
    const max = /Choose at most (\d+) files/.exec(text)?.[1] ?? "5";
    const selected = scored.slice(0, Number(max)).map((d) => d.path);
    yield { kind: "text_delta", messageId: "bm25", text: JSON.stringify(selected) };
    yield { kind: "done", finishReason: "stop" };
  }
}

interface ModeRun {
  result: MemoryRecallModeResult;
}

async function runMode(mode: "local-overlap" | "scripted-bm25", notes: readonly MemoryNoteFixture[], queries: readonly MemoryQueryCase[]): Promise<ModeRun> {
  const workspace = createTempWorkspace(`codepilot-eval-memory-${mode}-`, []);
  try {
    const cwd = workspace.dir;
    const rootDir = path.join(workspace.dir, "memory-root");
    const memoryDir = autoMemoryDir(cwd, rootDir);
    mkdirSync(memoryDir, { recursive: true });
    for (const note of notes) writeFileSync(path.join(memoryDir, note.file), note.body, "utf8");
    const provider = mode === "local-overlap" ? new CountingEmptyProvider() : new Bm25SelectorProvider();
    const labels: Array<{ expected: boolean; predicted: boolean }> = [];
    const results: MemoryQueryResult[] = [];
    for (const item of queries) {
      const recall = await recallRelevantMemoriesDetailed({
        provider,
        cwd,
        query: item.query,
        rootDir,
        recallMax: mode === "local-overlap" ? Math.max(20, notes.length) : 3,
        maxUnusedDays: 0,
      });
      const selected = selectedFilesFromBlock(recall?.block ?? null);
      const expected = [...item.expected].sort();
      for (const note of notes) {
        labels.push({ expected: expected.includes(note.file), predicted: selected.includes(note.file) });
      }
      results.push({
        query: item.query,
        expected,
        selected,
        missing: expected.filter((f) => !selected.includes(f)),
        unexpected: selected.filter((f) => !expected.includes(f)),
      });
    }
    const metrics = classificationMetrics(labels);
    const exact = results.filter((r) => r.missing.length === 0 && r.unexpected.length === 0).length;
    const falseRecall = results.filter((r) => r.expected.length === 0 && r.selected.length > 0).map((r) => ({ query: r.query, selected: r.selected }));
    return {
      result: {
        mode,
        description:
          mode === "local-overlap"
            ? "Production deterministic path: recallMax >= corpus size, so memoryRecall.ts uses candidateOverlapsQuery without a model call."
            : "Scripted BM25 proxy reads only the production selector's QUERY+INDEX prompt; measures selectPaths parsing/caps/plumbing, not production model accuracy.",
        providerCalls: provider.calls,
        pairMetrics: {
          ...metrics,
          precision: roundMetric(metrics.precision),
          recall: roundMetric(metrics.recall),
          f1: roundMetric(metrics.f1),
          falsePositiveRate: roundMetric(metrics.falsePositiveRate),
        },
        exactMatchQueries: exact,
        queryCount: results.length,
        falseRecallQueries: falseRecall,
        falsePositivePairs: results.reduce((sum, r) => sum + r.unexpected.length, 0),
        queries: results,
      },
    };
  } finally {
    workspace.cleanup();
  }
}

export interface MemoryRecallEvalResult {
  corpus: { notes: number; queries: number };
  localOverlap: MemoryRecallModeResult;
  scriptedBm25: MemoryRecallModeResult;
}

export async function runMemoryRecallEval(): Promise<MemoryRecallEvalResult> {
  const local = await runMode("local-overlap", MEMORY_RECALL_NOTES, MEMORY_RECALL_QUERIES);
  const bm25 = await runMode("scripted-bm25", MEMORY_RECALL_NOTES, MEMORY_RECALL_QUERIES);
  return {
    corpus: { notes: MEMORY_RECALL_NOTES.length, queries: MEMORY_RECALL_QUERIES.length },
    localOverlap: local.result,
    scriptedBm25: bm25.result,
  };
}

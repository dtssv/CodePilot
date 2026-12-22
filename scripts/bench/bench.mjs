#!/usr/bin/env node
// Hot-path benchmark harness — the measurement floor for WASM sinking
// decisions. Every number here is ops/sec over a fixed time window against
// the real production function loaded from package dist builds, driven by a
// deterministic synthetic corpus (see corpus.mjs). No real user state is
// ever read.
//
// Usage:
//   node scripts/bench/bench.mjs            — full suite, human table
//   node scripts/bench/bench.mjs --json     — machine output for baselines
//   node scripts/bench/bench.mjs --only=token — one benchmark group
//
// Interpreting: ops/sec is the throughput of the measured unit (one parse,
// one projection, one estimation call of the given size). Absolute numbers
// are machine-specific; comparisons are only meaningful same-machine,
// same-process flags. That is what before/after sinking measurements use.

import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { syntheticSessionLines, tokenizerCorpus, toolOutputCorpus } from "./corpus.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dist = (pkg, mod) => pathToFileURL(join(root, "packages", pkg, "dist", mod)).href;

const args = process.argv.slice(2);
const jsonMode = args.includes("--json");
const only = args.find((a) => a.startsWith("--only="))?.slice("--only=".length);

/** Run `fn` repeatedly for `windowMs` after a warmup pass; return ops/sec. */
function measure(fn, windowMs = 1200) {
  // Warmup: JIT tier-up plus cache settling — uncounted.
  const warmEnd = performance.now() + 150;
  while (performance.now() < warmEnd) fn();
  let ops = 0;
  const start = performance.now();
  const end = start + windowMs;
  while (performance.now() < end) {
    fn();
    ops++;
  }
  const elapsed = performance.now() - start;
  return (ops / elapsed) * 1000;
}

function fmt(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toFixed(1);
}

const results = [];
async function bench(group, name, fn, windowMs) {
  if (only && !group.includes(only) && !name.includes(only)) return;
  const ops = measure(fn, windowMs);
  results.push({ group, name, opsPerSec: Math.round(ops) });
  if (!jsonMode) console.log(`${group}/${name}: ${fmt(ops)} ops/s`);
}

// --- corpus construction (outside all timed regions) ---
const sessionLines = syntheticSessionLines(5000);
const tokCorpus = tokenizerCorpus();
const bigOutput = toolOutputCorpus(8000);

// --- 1. JSONL line parsing ---
// The unit a WASM sink would replace: one line → one object. The production
// read path is per-line JSON.parse in session-store; measuring the platform
// primitive directly is the honest baseline because any replacement is
// compared against exactly this cost center.
await bench("jsonl", "parse-line-avg", () => {
  // Rotate through lines so large and small lines average realistically.
  for (let i = 0; i < 50; i++) JSON.parse(sessionLines[(i * 97) % sessionLines.length]);
});

// --- 2. transcript projection ---
// The fold engine plus skeleton materialization is the shared cost across
// hosts; host materializers are thin object spreads. The adapter below is
// deliberately minimal (plain rows, no rendering enrichment) — it measures
// the engine a WASM sink would replace, not any one host's chrome.
const { projectTranscriptEvent } = await import(dist("ui-kit", "transcriptProjection.js"));
const { createTranscriptProjectionAdapter, domTranscriptProjectionPolicy, materializeDomPlainTranscriptRow } = await import(dist("ui-kit", "index.js"));
const projectionAdapter = createTranscriptProjectionAdapter({
  policy: domTranscriptProjectionPolicy,
  materializeMessage: (skeleton) => ({ kind: "message", msg: skeleton.message }),
  materializeTool: (skeleton) => ({ kind: "tool", tool: skeleton.tool }),
  materializePlain: materializeDomPlainTranscriptRow,
});
const parsedEvents = sessionLines.map((l) => JSON.parse(l));
await bench("projection", "project-event-avg", () => {
  let rows = [];
  for (let i = 0; i < 20; i++) {
    const ev = parsedEvents[(i * 131) % parsedEvents.length];
    const r = projectTranscriptEvent(rows, ev, projectionAdapter);
    if (r.handled) rows = r.rows;
  }
});
// The cost that actually bites on long sessions: re-projecting a growing
// transcript prefix. Measure the fold over 2000 events as one unit.
const prefix2000 = parsedEvents.slice(0, 2000);
await bench("projection", "fold-2000-events", () => {
  let rows = [];
  for (const ev of prefix2000) {
    const r = projectTranscriptEvent(rows, ev, projectionAdapter);
    if (r.handled) rows = r.rows;
  }
}, 600);

// --- 3. token estimation ---
const { heuristicTokens } = await import(dist("context", "tokens.js"));
await bench("token", "heuristic-short-400B", () => {
  heuristicTokens(tokCorpus.short);
});
await bench("token", "heuristic-medium-20kB", () => {
  heuristicTokens(tokCorpus.medium);
});
await bench("token", "heuristic-long-400kB", () => {
  heuristicTokens(tokCorpus.long);
}, 600);

// --- 4. redaction scanning ---
const { redactSecrets } = await import(dist("trust", "redact.js"));
await bench("redact", "scan-large-output", () => {
  redactSecrets(bigOutput);
}, 600);

// --- 5. truncation ---
const { truncateNumberedByBytes } = await import(dist("tools", "read_file.js"));
await bench("truncate", "numbered-large-output", () => {
  truncateNumberedByBytes(bigOutput, 50_000);
}, 600);

if (jsonMode) {
  console.log(JSON.stringify({
    when: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    results,
  }, null, 2));
} else {
  console.log(`\nnode ${process.version} ${process.platform}/${process.arch} — ${results.length} benchmarks`);
}

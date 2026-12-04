// Golden transcript replay harness. A scenario drives a real Session
// end-to-end against a scripted provider; the persisted JSONL transcript is normalized into a
// deterministic shape and compared against a committed golden file. Any
// orchestration refactor (step machine, seal order, resume ladder) that
// changes transcript semantics shows up here as an exact diff — not as a
// vague downstream breakage weeks later.
//
// Regenerate after an INTENTIONAL semantic change: GOLDEN_UPDATE=1 pnpm test.

import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import type { Event } from "../../src/types.js";
import { projectStateRoot } from "../../src/workspace/projectState.js";

const GOLDEN_DIR = new URL("../golden/", import.meta.url).pathname;

/** Fields whose values are nondeterministic across runs (ids, timestamps,
 * durations). They are replaced by stable placeholders keyed on first
 * appearance so cross-references (tool_call.id ↔ tool_result.toolCallId)
 * stay checkable in the golden. */
const VOLATILE_KEYS = new Set([
  "ts",
  "timestamp",
  "createdAt",
  "updatedAt",
  "enqueuedAt",
  "startedAt",
  "completedAt",
  "finishedAt",
  "endedAt",
  "durationMs",
  "ms",
]);

// Id-shaped fragments anywhere inside a string (whole values AND composites
// like a WAL `fingerprint` of "1:msg_<uuid>"). Each distinct fragment maps to
// one stable placeholder so cross-references stay consistent within a run.
const EMBEDDED_ID =
  /(?:msg_|tc_|call_|perm_|sub_|inv_|hook_|inbox_|node_)[0-9A-Za-z_-]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

function normalizeValue(
  value: unknown,
  ids: Map<string, string>,
  paths: ReadonlyArray<[string, string]>,
): unknown {
  if (typeof value === "string") {
    // Machine-specific absolute paths (scenario cwd, per-project state root)
    // → placeholders, so goldens are identical across machines and runs.
    let text = value;
    for (const [actual, placeholder] of paths) {
      if (actual && text.includes(actual)) text = text.split(actual).join(placeholder);
    }
    // Session/message/tool ids and uuids → stable placeholders, whether the
    // whole value is an id or ids are embedded in a composite string.
    return text.replace(EMBEDDED_ID, (fragment) => {
      if (!ids.has(fragment)) ids.set(fragment, `<id${ids.size}>`);
      return ids.get(fragment)!;
    });
  }
  if (Array.isArray(value)) return value.map((v) => normalizeValue(v, ids, paths));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // Exact volatile keys, plus any *Ms duration-shaped field (ttftMs,
      // latencyMs, elapsedMs, …): timings can never be golden-stable.
      if (VOLATILE_KEYS.has(k) || /Ms$/.test(k)) {
        out[k] = "<ts>";
        continue;
      }
      // ids inside known id-shaped fields normalize even without prefix matches.
      if (typeof v === "string" && /(^id$|Id$|_id$|sessionId|toolCallId|messageId|invocationId)/.test(k)) {
        if (!ids.has(v)) ids.set(v, `<id${ids.size}>`);
        out[k] = ids.get(v);
        continue;
      }
      out[k] = normalizeValue(v, ids, paths);
    }
    return out;
  }
  return value;
}

/** Normalize a persisted transcript into its deterministic golden shape.
 * `cwd` is the scenario working directory: it and the per-project state root
 * derived from it are replaced with placeholders throughout. */
export function normalizeTranscript(events: readonly Event[], cwd = ""): unknown[] {
  const ids = new Map<string, string>();
  const paths: Array<[string, string]> = cwd
    ? [
        [projectStateRoot(cwd), "<project-state>"],
        [cwd, "<cwd>"],
      ]
    : [];
  return events.map((e) => normalizeValue(e, ids, paths));
}

export interface GoldenComparison {
  ok: boolean;
  /** Unified-ish diff lines when mismatched (first difference context). */
  diff?: string;
  goldenPath: string;
}

/** Compare a live transcript against the committed golden, or write/update
 * the golden when GOLDEN_UPDATE=1. Missing goldens are created on first run
 * with GOLDEN_UPDATE=1 and fail otherwise (a new scenario must be reviewed). */
export function compareWithGolden(
  scenario: string,
  events: readonly Event[],
  cwd = "",
): GoldenComparison {
  const goldenPath = join(GOLDEN_DIR, `${scenario}.golden.json`);
  const actual = JSON.stringify(normalizeTranscript(events, cwd), null, 2) + "\n";
  if (process.env.GOLDEN_UPDATE === "1") {
    mkdirSync(GOLDEN_DIR, { recursive: true });
    writeFileSync(goldenPath, actual, "utf8");
    return { ok: true, goldenPath };
  }
  if (!existsSync(goldenPath)) {
    return {
      ok: false,
      goldenPath,
      diff: `no golden file at ${goldenPath} — run with GOLDEN_UPDATE=1 and review the transcript before committing it`,
    };
  }
  const expected = readFileSync(goldenPath, "utf8");
  if (expected === actual) return { ok: true, goldenPath };
  // First-difference context: line-oriented, compact.
  const a = expected.split("\n");
  const b = actual.split("\n");
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const start = Math.max(0, i - 2);
  const ctx = (lines: string[], mark: string) =>
    lines.slice(start, start + 8).map((l, j) => `${start + j === i ? mark : " "} ${l}`).join("\n");
  return {
    ok: false,
    goldenPath,
    diff:
      `first difference at line ${i + 1} of ${goldenPath}\n` +
      `--- golden\n${ctx(a, "-")}\n+++ actual\n${ctx(b, "+")}\n` +
      `(if this change is intentional, regenerate: GOLDEN_UPDATE=1)`,
  };
}

// Golden transcript replay harness. A scenario drives a real Session
// end-to-end against a scripted provider; the persisted JSONL transcript is normalized into a
// deterministic shape and compared against a committed golden file. Any
// orchestration refactor (seal order, resume ladder) that
// changes transcript semantics shows up here as an exact diff — not as a
// vague downstream breakage weeks later.
//
// Regenerate after an INTENTIONAL semantic change: GOLDEN_UPDATE=1 pnpm test.

import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Event } from "../../src/types.js";
import { projectStateRoot } from "@codepilot/paths/projectState.js";
import { fingerprintProviderCalls, normalizeValue, stableStringify } from "@codepilot/providers/requestFingerprint.js";
export { fingerprintProviderCalls } from "@codepilot/providers/requestFingerprint.js";

const GOLDEN_DIR = fileURLToPath(new URL("../golden/", import.meta.url));

/** Fields whose values are nondeterministic across runs (ids, timestamps,
 * durations). They are replaced by stable placeholders keyed on first
 * appearance so cross-references (tool_call.id ↔ tool_result.toolCallId)
 * stay checkable in the golden. */
// Id-shaped fragments anywhere inside a string (whole values AND composites
// like a WAL `fingerprint` of "1:msg_<uuid>"). Each distinct fragment maps to
// one stable placeholder so cross-references stay consistent within a run.
function normalizeArtifactRefs(value: unknown, refs: Map<string, string>): unknown {
  if (typeof value === "string") {
    if (!/^art_[a-f0-9]{16,128}$/.test(value)) return value;
    if (!refs.has(value)) refs.set(value, `<art${refs.size}>`);
    return refs.get(value)!;
  }
  if (Array.isArray(value)) return value.map((v) => normalizeArtifactRefs(v, refs));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = normalizeArtifactRefs(v, refs);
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
  const artifactRefs = new Map<string, string>();
  const paths: Array<[string, string]> = cwd
    ? [
        [projectStateRoot(cwd), "<project-state>"],
        [cwd, "<cwd>"],
      ]
    : [];
  // Artifact refs are exact content hashes. The manifest/component hashes pin
  // semantic drift; the refs themselves include volatile wall-clock/env bytes
  // by design, so goldens preserve only their repeat identity.
  return events.map((e) => normalizeArtifactRefs(normalizeValue(e, ids, paths), artifactRefs));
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

// ---------------------------------------------------------------------------
// Provider-input fingerprint oracle
// ---------------------------------------------------------------------------
// The transcript golden pins what the loop PERSISTED; this pins what the loop
// SENT. Every provider request is normalized through the same volatile-field
// machinery, canonically serialized, and hashed — a system-prompt regression,
// tool-declaration drift, or message-ordering change fails here even when the
// transcript happens to come out identical.

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import type { StreamChatOptions } from "@codepilot/contracts/chatProvider.js";


/** Compare a run's provider-input fingerprint sequence against the committed
 * sidecar golden (`<scenario>.input-fp.golden.json`), same GOLDEN_UPDATE=1
 * regeneration discipline as the transcript golden. */
export function compareFingerprintsWithGolden(
  scenario: string,
  calls: readonly StreamChatOptions[],
  cwd = "",
): GoldenComparison {
  const goldenPath = join(GOLDEN_DIR, `${scenario}.input-fp.golden.json`);
  const actual = JSON.stringify(fingerprintProviderCalls(calls, cwd), null, 2) + "\n";
  if (process.env.GOLDEN_UPDATE === "1") {
    mkdirSync(GOLDEN_DIR, { recursive: true });
    writeFileSync(goldenPath, actual, "utf8");
    return { ok: true, goldenPath };
  }
  if (!existsSync(goldenPath)) {
    return {
      ok: false,
      goldenPath,
      diff: `no fingerprint golden at ${goldenPath} — run with GOLDEN_UPDATE=1 and review before committing`,
    };
  }
  const expected = readFileSync(goldenPath, "utf8");
  if (expected === actual) return { ok: true, goldenPath };
  return {
    ok: false,
    goldenPath,
    diff: `provider-input fingerprints drifted\nexpected: ${expected.trim()}\nactual:   ${actual.trim()}`,
  };
}

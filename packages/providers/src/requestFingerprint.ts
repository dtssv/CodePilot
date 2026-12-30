// Provider request fingerprinting: canonical normalization + sha256 of what
// the loop SENT (not what it persisted). Shared by the golden-replay oracle
// (cross-run determinism) and runtime session fingerprint persistence (—
// replay verifies production inputs, so both sides normalize volatile fields
// identically: wall-clock timestamps, random ids, machine paths).

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { StreamChatOptions } from "@codepilot/contracts/chatProvider.js";
import { projectStateRoot } from "@codepilot/platform/projectState.js";

const EMBEDDED_ID = /(?:msg_|tc_|call_|perm_|sub_|inv_|hook_|inbox_|node_)[0-9A-Za-z_-]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const ENV_BLOCK = /<environment>[\s\S]*?<\/environment>/g;
const SHELL_ENV_BLOCK = /\n*<shell_environment>[\s\S]*?<\/shell_environment>\n*/g;
const SANDBOX_OFF_NOTE = /Sandbox: mode=off \(no OS confinement\)\.[^\n]*/g;
const TODAY_LINE = /(^|\n)today: \d{4}-\d{2}-\d{2}/g;
const BACKSLASH = /\\/g;
const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})/g;
const ID_KEY = /(^id$|Id$|_id$|sessionId|toolCallId|messageId|invocationId)/;
const DURATION_KEY = /Ms$/;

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

export function normalizeValue(value: unknown, ids: Map<string, string>, paths: ReadonlyArray<[string, string]>): unknown {
  if (typeof value === "string") {
    // Machine-specific absolute paths (scenario cwd, per-project state root)
    // → placeholders, so goldens are identical across machines and runs.
    let text = value;
    for (const [actual, placeholder] of paths) {
      if (actual && text.includes(actual)) text = text.split(actual).join(placeholder);
    }
    // Host facts inside <environment> are true but not a contract: kernel
    // version, shell path, timezone and arch differ across CI runners and
    // would otherwise rewrite every golden. The shell facts that a sandbox
    // backend injects as a separate <shell_environment> block (and the
    // matching omission of the `shell:` line) are host-specific too, so both
    // are folded to the same canonical shape every platform produces.
    if (text.includes("<environment>")) {
      text = text.replace(ENV_BLOCK, (block) =>
        block
          .replace(/^arch: .+$/m, "arch: <arch>")
          .replace(/^os: .+$/m, "os: <os>")
          .replace(/^shell: .+\n?/m, "")
          .replace(/^timezone: .+$/m, "timezone: <tz>"),
      );
    }
    if (text.includes("<shell_environment>")) text = text.replace(SHELL_ENV_BLOCK, "\n\n");
    // The mode=off sandbox note names the shell swap on hosts whose bash runs
    // through WSL — true, but a host fact no other platform emits. Fold it to
    // the base note so the volatile runtime_context fingerprints the same way
    // on every runner.
    if (text.includes("Sandbox: mode=off")) {
      text = text.replace(SANDBOX_OFF_NOTE, "Sandbox: mode=off (no OS confinement).");
    }
    // The runtime block names the calendar date so the model can reason about
    // "today". That date is real request content, but it rolls at midnight and
    // would rewrite every golden overnight.
    if (text.includes("today: ")) text = text.replace(TODAY_LINE, "$1today: <today>");
    // Tool results and paths keep the host separator. Goldens are written
    // with forward slashes; fold Windows separators so both runners hash
    // the same request.
    if (text.includes("\\")) text = text.replace(BACKSLASH, "/");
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
      if (VOLATILE_KEYS.has(k) || DURATION_KEY.test(k)) {
        out[k] = "<ts>";
        continue;
      }
      // ids inside known id-shaped fields normalize even without prefix matches.
      if (typeof v === "string" && ID_KEY.test(k)) {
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

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      // Undefined object fields are absent wire state, not JSON null. Provider
      // adapters often construct options objects with explicit undefined keys;
      // reconstruction snapshots legitimately omit those keys instead.
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function fingerprintPaths(cwd: string): Array<[string, string]> {
  // Longest-first: the per-project state root and the random-per-run agent
  // home both embed the machine home; the system prompt renders global paths
  // (scratch, project_state_dir) that the transcript itself never carries.
  return cwd
    ? [
        [projectStateRoot(cwd), "<project-state>"],
        [join(homedir(), ".codepilot"), "<cp-home>"],
        [cwd, "<cwd>"],
        [homedir(), "<home>"],
      ]
    : [];
}

function canonicalFingerprintText(value: unknown, ids: Map<string, string>, cwd: string): string {
  const normalized = normalizeValue(value, ids, fingerprintPaths(cwd));
  // Wall-clock embedded in runtime_context strings (`now: <iso>`) is real
  // request content but volatile noise for drift detection — normalize to a
  // placeholder just like ids/timestamps in structural fields.
  return stableStringify(normalized).replace(ISO_TIMESTAMP, "<iso-ts>");
}

function digestCanonical(canonical: string): string {
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/** Canonical exact-value fingerprint without id/path/time normalization.
 * Used only to decide whether two same-run views differ; drift fingerprints
 * use the normalized variant below. */
export function fingerprintExactRequestValue(value: unknown): string {
  return digestCanonical(stableStringify(value));
}

/** Fingerprint one request component with the same volatile-field
 * normalization as a full provider-call fingerprint. Used for durable
 * per-channel manifests (messages/system/tools/controls). */
export function fingerprintRequestValue(value: unknown, cwd = ""): string {
  return digestCanonical(canonicalFingerprintText(value, new Map(), cwd));
}

/** One fingerprint per provider call: sha256 of the canonical normalized
 * request, truncated. Ordering inside messages/tools arrays is significant
 * (it is part of what the provider sees); object key order is not. */
export function fingerprintProviderCalls(calls: readonly StreamChatOptions[], cwd = ""): string[] {
  const ids = new Map<string, string>();
  return calls.map((call, idx) => {
    // Host-only transport/bookkeeping fields are not model input. inputFit is
    // derivation metadata whose wire-affecting result is already represented
    // by maxTokens; callbacks/abort state would otherwise serialize as null or
    // empty objects and make identical provider inputs differ by attachment.
    const { inputFit: _inputFit, signal: _signal, onRetry: _onRetry, onRateLimit: _onRateLimit, auxiliary: _auxiliary, ...wireCall } = call;
    const canonical = canonicalFingerprintText(wireCall as unknown, ids, cwd);
    if (process.env.FP_DEBUG === "1") {
      writeFileSync(`/tmp/fpdebug-call${idx}.json`, canonical, "utf8");
    }
    return digestCanonical(canonical);
  });
}

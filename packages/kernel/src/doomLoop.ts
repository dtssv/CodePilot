// Doom-loop detection: detects when the agent loops (repeats calls without
// progress). Layers: per-signature (3rd → warn, 4th → refuse), sequence-level
// (rotating batches), and path-level read_file overlap (soft budget, never refuses).

/** Signature of a single tool call: tool name + stable input hash. */
export function signature(toolName: string, input: unknown): string {
  // Stable serialization: sort object keys so {a:1,b:2} === {b:2,a:1}.
  const stable = canonicalize(input);
  return `${toolName}::${stable}`;
}

function canonicalize(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(",")}}`;
}

/** Normalize a filesystem path for path-level dedup (slash style, no ./). */
function normalizePathKey(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "") || ".";
}

/**
 * Path-scoped key for tools that re-target the same resource with varying
 * window args. Returns null when the tool/input has no path aggregation.
 */
export function pathKey(toolName: string, input: unknown): string | null {
  if (toolName !== "read_file") return null;
  if (!input || typeof input !== "object") return null;
  const path = (input as Record<string, unknown>).path;
  if (typeof path !== "string" || path.trim() === "") return null;
  return `read_file::path:${normalizePathKey(path)}`;
}

/** The 1-based inclusive line window a `read_file` input requests, or null for
 * a whole-file read (which we treat as covering everything). `startLine` is
 * 0-based in the tool input; `maxLines` bounds the count. */
export function readWindow(input: unknown): { from: number; to: number } | null {
  if (!input || typeof input !== "object") return null;
  const obj = input as Record<string, unknown>;
  const startLine = typeof obj.startLine === "number" ? obj.startLine : 0;
  const maxLines = typeof obj.maxLines === "number" ? obj.maxLines : undefined;
  // Whole-file read: covers everything. Use a sentinel upper bound.
  if (startLine === 0 && maxLines === undefined) return { from: 1, to: Number.MAX_SAFE_INTEGER };
  const from = startLine + 1;
  const to = maxLines === undefined ? Number.MAX_SAFE_INTEGER : startLine + maxLines;
  return { from, to: Math.max(from, to) };
}

/** Fraction of the requested window `req` already covered by `prior`. 1 = fully
 * re-reading ground already read (a spiral); 0 = a fresh, non-overlapping
 * region (progress). A whole-file read overlapping a whole-file read = 1. */
export function windowOverlapFraction(req: { from: number; to: number }, prior: { from: number; to: number }): number {
  const lo = Math.max(req.from, prior.from);
  const hi = Math.min(req.to, prior.to);
  const inter = Math.max(0, hi - lo + 1);
  // Cap req length to a sane finite value so a MAX_SAFE_INTEGER window divides.
  const reqLen = Math.max(1, Math.min(req.to, req.from + 1_000_000) - req.from + 1);
  return Math.min(1, inter / reqLen);
}

/** A windowed read counts toward the path spiral budget only when it overlaps
 * an already-read region by at least this fraction. Below it the read is
 * advancing through the file (legitimate paging) and resets the budget. */
export const PATH_OVERLAP_THRESHOLD = 0.6;

/**
 * Normalize a question to its semantic core (lowercased, digits/punctuation/
 * whitespace/data-dump stripped) so reworded or re-id'd repeats collapse.
 * Option labels excluded (models shuffle them between asks).
 */
function questionFingerprints(input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const qs = (input as { questions?: unknown | undefined }).questions;
  if (!Array.isArray(qs)) return [];
  const out: string[] = [];
  for (const q of qs) {
    const text = q && typeof q === "object" ? (q as { question?: unknown | undefined }).question : undefined;
    if (typeof text !== "string") continue;
    const norm = text
      .toLowerCase()
      // Drop everything after the first blank line — models append
      // "current data:\n• …" blocks that change between asks.
      .split(/\n\s*\n/)[0]!
      .replace(/[\d.,%·•:：()（）[\]{}"'`，。、？?！!\-—\s]+/g, "")
      .trim();
    if (norm.length >= 4) out.push(norm);
  }
  return out;
}

/** Character-bigram Jaccard similarity of two normalized questions. Catches
 * reworded repeats ("选择谁" vs "你选择谁") that exact-equality misses, while
 * staying near 0 for genuinely different questions. */
export function questionSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const grams = (s: string): Set<string> => {
    const g = new Set<string>();
    if (s.length === 1) {
      g.add(s);
      return g;
    }
    for (let i = 0; i < s.length - 1; i++) g.add(s.slice(i, i + 2));
    return g;
  };
  const ga = grams(a);
  const gb = grams(b);
  if (ga.size === 0 || gb.size === 0) return 0;
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter++;
  return inter / (ga.size + gb.size - inter);
}

/** Two questions are "the same" (for re-ask detection) at this threshold. */
export const QUESTION_SIMILARITY_THRESHOLD = 0.7;

/** Header line read_file prepends to its body, e.g. "(585 lines, 23249 bytes;
 * showing lines 2-151)". We parse it to recover the 1-based window the body
 * represents so a cached full read can be re-sliced for a narrower request. */
const READ_FILE_HEADER = /^\((\d+) lines, \d+ bytes(?:; showing lines (\d+)-(\d+))?\)/;

/** Re-slice a cached read_file body to the requested window, returning just
 * those numbered lines with an adjusted header. Returns `null` (MISS) when the
 * requested window starts outside the lines the cached body covers, or when a
 * window is requested but the header can't be parsed — caller must re-read.
 * A full-file / no-window request returns the full cached body. */
function sliceWindow(cached: string, input: unknown): string | null {
  if (!input || typeof input !== "object") return cached;
  const obj = input as Record<string, unknown>;
  const startLine = typeof obj.startLine === "number" ? obj.startLine : 0;
  const maxLines = typeof obj.maxLines === "number" ? obj.maxLines : undefined;
  // No window requested → the full cached body is exactly right.
  if (startLine === 0 && maxLines === undefined) return cached;

  // A window WAS requested but we can't locate it in the cached body — miss
  // and let the caller re-read, rather than pass off the full body as the
  // window.
  const nl = cached.indexOf("\n");
  if (nl < 0) return null;
  const header = cached.slice(0, nl);
  const m = READ_FILE_HEADER.exec(header);
  if (!m) return null;
  const totalLines = Number(m[1]);
  // 1-based inclusive range the cached body covers (full file when absent).
  const bodyFrom = m[2] ? Number(m[2]) : 1;
  const bodyTo = m[3] ? Number(m[3]) : totalLines;

  // Requested 1-based inclusive range.
  const wantFrom = startLine + 1;
  const wantTo = maxLines === undefined ? totalLines : Math.min(startLine + maxLines, totalLines);
  // Cache doesn't cover the request (cached a narrow window, caller wants a
  // line outside it) → MISS. The caller re-reads the real window instead of
  // receiving the wrong lines labelled as the requested ones.
  if (wantFrom < bodyFrom || wantFrom > bodyTo) return null;

  // read_file joins header and body with a blank line ("header\n\nbody"), so
  // strip that separator before splitting — otherwise lines[0] is "" and the
  // window is off by one.
  const raw = cached.slice(nl + 1);
  const body = raw.startsWith("\n") ? raw.slice(1) : raw;
  const lines = body.split("\n");
  // lines[i] holds body line number (bodyFrom + i). wantFrom..wantTo inclusive.
  const offStart = wantFrom - bodyFrom;
  const offEndExclusive = Math.min(wantTo, bodyTo) - bodyFrom + 1;
  const slice = lines.slice(offStart, offEndExclusive).join("\n");
  const shown = `(${totalLines} lines; showing lines ${wantFrom}-${Math.min(wantTo, bodyTo)} — replayed from cache)`;
  return `${shown}\n\n${slice}`;
}

interface DoomLoopCheck {
  /** The number of times this exact (tool, input) has been called so far
   * in this run, INCLUDING the current call. */
  count: number;
  /** True when we should refuse the call (model is clearly stuck). */
  refuse: boolean;
  /** True when we should warn but still execute. */
  warn: boolean;
  /** Human-readable message for the model. */
  message: string;
  /** Which detection layer fired, for telemetry. Absent when neither. */
  kind?: "warn" | "refuse" | "seq" | "path" | "ask_reask" | undefined;
}

export const WARN_THRESHOLD = 3;
export const REFUSE_THRESHOLD = 4;

/** Polling tools whose identical repeated calls are expected waiting rather
 * than a stuck loop. Excluded from layers 1/2 by default; user `exclude`
 * patterns add to this set. */
export const DEFAULT_DOOM_LOOP_EXCLUDES: readonly string[] = ["bash_output"];

/** Path-level threshold for `read_file`. Only OVERLAPPING re-reads count toward
 * this; advancing/paging reads reset it. We WARN at this count and never refuse. */
export const PATH_WARN_THRESHOLD = 3;

/** Sequence-loop detection window. If ≥ SEQ_REPEAT of the last SEQ_WINDOW
 * signatures already appeared in the SEQ_WINDOW before them, the model is
 * re-walking a batch of calls — a rotating loop. */
export const SEQ_WINDOW = 6;
export const SEQ_REPEAT = 4;

/**
 * Idempotent-call result cache, outliving a single run so a read/grep/ls/glob
 * result cached in one prompt replays in the next. Loop-detection counters
 * still reset per run; cached bodies persist across prompts.
 */
/** Cap how many distinct call signatures we keep (LRU). */
const DEDUP_MAX_ENTRIES = 64;
/** Cap total cached body characters across both maps (approx). */
const DEDUP_MAX_CHARS = 1_500_000;
/** Skip caching a single body above this — replay would cost as much as re-reading. */
const DEDUP_MAX_ENTRY_CHARS = 256_000;

export class DedupCache {
  /** Only `read_file` is replayed: its freshness can be validated against the
   * file observation store. Directory listings and search results have no cheap
   * complete freshness check, so they are counted for loop detection but always
   * re-executed. */
  private dedupable = new Set(["read_file"]);
  private resultCache = new Map<string, { content: string; artifactRef?: string | undefined }>();
  /** Path-keyed cache for read_file: any successful read of a path is
   * replayed for later windowed reads of the same path. */
  private pathResultCache = new Map<string, { content: string; artifactRef?: string | undefined }>();
  /** Insertion/access order for LRU eviction (exact-signature keys). */
  private resultOrder: string[] = [];
  private pathOrder: string[] = [];
  private cachedChars = 0;
  /** Permission-policy version (`PermissionEngine.policyVersion`) the cached
   * results were produced under. Results are served only under that same
   * version: a call with any other version flushes the cache first, so a new
   * deny rule, a narrower boundary or a mode/model switch can never be
   * bypassed by a replay. Calls without a version skip the check. */
  private policyVersion = 0;

  /** Flush the cache when `version` differs from the one it was filled under. */
  private syncPolicyVersion(version: number | undefined): void {
    if (version === undefined || version === this.policyVersion) return;
    this.clear();
    this.policyVersion = version;
  }

  isDedupable(toolName: string): boolean {
    return this.dedupable.has(toolName);
  }

  cachedResult(toolName: string, input: unknown, policyVersion?: number): { content: string; artifactRef?: string | undefined } | undefined {
    if (!this.dedupable.has(toolName)) return undefined;
    this.syncPolicyVersion(policyVersion);
    const sig = signature(toolName, input);
    const exact = this.resultCache.get(sig);
    if (exact) {
      touchOrder(this.resultOrder, sig);
      return exact;
    }
    const pk = pathKey(toolName, input);
    if (!pk) return undefined;
    const cached = this.pathResultCache.get(pk);
    if (!cached) return undefined;
    const sliced = sliceWindow(cached.content, input);
    // The cache can't cover the requested window → miss, so the caller re-runs
    // the real read instead of being served the wrong (earlier) window.
    if (sliced === null) return undefined;
    touchOrder(this.pathOrder, pk);
    return { content: sliced, artifactRef: cached.artifactRef };
  }

  cachedResultKind(toolName: string, input: unknown, policyVersion?: number): "exact" | "path" | null {
    if (!this.dedupable.has(toolName)) return null;
    this.syncPolicyVersion(policyVersion);
    if (this.resultCache.has(signature(toolName, input))) return "exact";
    const pk = pathKey(toolName, input);
    // Mirror cachedResult: a path entry that can't cover the requested window
    // is NOT a hit, so the "served from cache" prefix is never shown for it.
    if (pk) {
      const cached = this.pathResultCache.get(pk);
      if (cached && sliceWindow(cached.content, input) !== null) return "path";
    }
    return null;
  }

  recordResult(
    toolName: string,
    input: unknown,
    result: {
      content: string;
      artifactRef?: string | undefined;
      isError?: boolean | undefined;
    },
    policyVersion?: number,
  ): void {
    if (!this.dedupable.has(toolName)) return;
    if (result.isError) return;
    // Stamp the entry with the version its permission decision was made under.
    this.syncPolicyVersion(policyVersion);
    // Never cache compaction fold stubs: replaying one would make the blind
    // spot permanent — the model would keep re-receiving "[folded tool_result]".
    if (result.content.startsWith("[folded tool_result")) return;
    // Oversized bodies: keep only an artifact pointer when present, else skip.
    const storeContent =
      result.content.length > DEDUP_MAX_ENTRY_CHARS
        ? result.artifactRef
          ? `[dedup: body omitted — use read_artifact ${result.artifactRef}]`
          : null
        : result.content;
    if (storeContent === null) return;
    const entry = { content: storeContent, artifactRef: result.artifactRef };
    const sig = signature(toolName, input);
    this.putExact(sig, entry);
    const pk = pathKey(toolName, input);
    if (pk) {
      const prev = this.pathResultCache.get(pk);
      // Prefer the longer body (full file over a small window).
      if (!prev || storeContent.length >= prev.content.length) {
        this.putPath(pk, entry, prev);
      }
    }
    this.evictIfNeeded();
  }

  /** A tool that can change the workspace ran: cached reads are now stale. */
  clear(): void {
    this.resultCache.clear();
    this.pathResultCache.clear();
    this.resultOrder = [];
    this.pathOrder = [];
    this.cachedChars = 0;
  }

  private putExact(sig: string, entry: { content: string; artifactRef?: string | undefined }): void {
    const prev = this.resultCache.get(sig);
    if (prev) this.cachedChars -= prev.content.length;
    this.resultCache.set(sig, entry);
    this.cachedChars += entry.content.length;
    touchOrder(this.resultOrder, sig);
  }

  private putPath(
    pk: string,
    entry: { content: string; artifactRef?: string | undefined },
    prev: { content: string; artifactRef?: string | undefined } | undefined,
  ): void {
    if (prev) this.cachedChars -= prev.content.length;
    this.pathResultCache.set(pk, entry);
    this.cachedChars += entry.content.length;
    touchOrder(this.pathOrder, pk);
  }

  private evictIfNeeded(): void {
    while (this.resultOrder.length + this.pathOrder.length > DEDUP_MAX_ENTRIES || this.cachedChars > DEDUP_MAX_CHARS) {
      if (this.resultOrder.length >= this.pathOrder.length && this.resultOrder.length > 0) {
        const oldest = this.resultOrder.shift()!;
        const gone = this.resultCache.get(oldest);
        if (gone) this.cachedChars -= gone.content.length;
        this.resultCache.delete(oldest);
      } else if (this.pathOrder.length > 0) {
        const oldest = this.pathOrder.shift()!;
        const gone = this.pathResultCache.get(oldest);
        if (gone) this.cachedChars -= gone.content.length;
        this.pathResultCache.delete(oldest);
      } else {
        break;
      }
    }
    if (this.cachedChars < 0) this.cachedChars = 0;
  }
}

function touchOrder(order: string[], key: string): void {
  const i = order.indexOf(key);
  if (i >= 0) order.splice(i, 1);
  order.push(key);
}

/** Resolved loop-detection knobs (every field present) + an exclude matcher.
 * Built from the user's optional config overlaid on the built-in constants. */
interface DoomLoopOptions {
  warnAt?: number | undefined;
  refuseAt?: number | undefined;
  seqWindow?: number | undefined;
  seqRepeat?: number | undefined;
  /** Whether a tripped rotating-batch loop refuses (default true) or warns. */
  seqRefuse?: boolean | undefined;
  pathWarnAt?: number | undefined;
  pathOverlap?: number | undefined;
  /** Tool names or `tool::glob` patterns never counted toward layer 1/2. */
  exclude?: string[] | undefined;
}

/** A resolved exclusion test. A pattern matches either the bare tool name or,
 * when it contains `::`, the `tool::<inputGlob>` signature form — `*`/`?`
 * globs, case-insensitive. */
function compileExclude(patterns: readonly string[]): (toolName: string, sig: string) => boolean {
  if (patterns.length === 0) return () => false;
  const toRe = (pattern: string): RegExp => {
    const body = pattern
      .split(/(\*|\?)/)
      .map((part) => (part === "*" ? ".*" : part === "?" ? "." : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
      .join("");
    try {
      return new RegExp(`^${body}$`, "i");
    } catch {
      return /$a^/; // never matches
    }
  };
  const compiled = patterns.map((p) => ({
    hasSig: p.includes("::"),
    re: toRe(p),
  }));
  return (toolName: string, sig: string): boolean => compiled.some((c) => (c.hasSig ? c.re.test(sig) : c.re.test(toolName)));
}

export class DoomLoopDetector {
  private counts = new Map<string, number>();
  /** Ordered list of call signatures across the whole run, for
   * sequence-level (rotating) loop detection. */
  private seq: string[] = [];
  /** Per-path OVERLAPPING-read counts (read_file only). Only re-reads that
   * cover ground already read bump this; advancing/paging reads reset it. */
  private pathCounts = new Map<string, number>();
  /** Per-path list of line windows already read, to tell a spiral (overlapping
   * re-read) apart from legitimate paging (advancing, non-overlapping). */
  private pathWindows = new Map<string, Array<{ from: number; to: number }>>();
  /** Fingerprints of questions the user has ALREADY answered this run. A new
   * ask whose questions are all in here is a redundant re-ask (info already
   * in hand) and is refused — regardless of how many times it happened. */
  private answeredQuestions = new Set<string>();
  /** Result cache. Injected by the session so it survives across prompts;
   * defaults to a run-local cache when none is supplied (tests, subagents). */
  private readonly cache: DedupCache;

  /** Resolved thresholds (user config overlaid on the built-in constants). */
  private readonly warnAt: number;
  private readonly refuseAt: number;
  private readonly seqWindow: number;
  private readonly seqRepeat: number;
  private readonly seqRefuse: boolean;
  private readonly pathWarnAt: number;
  private readonly pathOverlap: number;
  private readonly isExcluded: (toolName: string, sig: string) => boolean;

  constructor(cache?: DedupCache, options?: DoomLoopOptions) {
    this.cache = cache ?? new DedupCache();
    // 0 = "never refuse": fold it to infinity so the gate can't fire.
    const refuse = options?.refuseAt;
    this.refuseAt = refuse === 0 ? Number.POSITIVE_INFINITY : (refuse ?? REFUSE_THRESHOLD);
    this.warnAt = options?.warnAt ?? WARN_THRESHOLD;
    this.seqWindow = options?.seqWindow ?? SEQ_WINDOW;
    this.seqRepeat = options?.seqRepeat ?? SEQ_REPEAT;
    this.seqRefuse = options?.seqRefuse !== false;
    this.pathWarnAt = options?.pathWarnAt ?? PATH_WARN_THRESHOLD;
    this.pathOverlap = options?.pathOverlap ?? PATH_OVERLAP_THRESHOLD;
    this.isExcluded = compileExclude([...DEFAULT_DOOM_LOOP_EXCLUDES, ...(options?.exclude ?? [])]);
  }

  /** Thresholds exposed as static constants for callers that need to
   * peek without incrementing (e.g. post-execution warn checks). */
  static readonly WARN_THRESHOLD = WARN_THRESHOLD;
  static readonly REFUSE_THRESHOLD = REFUSE_THRESHOLD;
  static readonly PATH_WARN_THRESHOLD = PATH_WARN_THRESHOLD;
  static readonly PATH_OVERLAP_THRESHOLD = PATH_OVERLAP_THRESHOLD;
  static readonly SEQ_WINDOW = SEQ_WINDOW;
  static readonly SEQ_REPEAT = SEQ_REPEAT;

  /** Record a tool call and return whether it should be warned/refused.
   *
   * NOTE: this records the call (increments counts, appends to the
   * sequence) BEFORE deciding, so a refused call still counts toward
   * future detection. Callers that refuse must NOT execute the tool. */
  check(toolName: string, input: unknown): DoomLoopCheck {
    const sig = signature(toolName, input);

    // Excluded tools skip layers 1/2 (a legitimate idempotent poll must not be
    // warned/refused); results still dedupe via the cache. The ask_user_question
    // re-ask guard and read_file path layer still apply.
    const excluded = this.isExcluded(toolName, sig);
    let count = 0;
    if (!excluded) {
      count = (this.counts.get(sig) ?? 0) + 1;
      this.counts.set(sig, count);
    }

    // Interactive-question guard: refuse re-asking a question the user already
    // answered this run (information-already-in-hand, not a count). Questions
    // are fingerprinted by normalized text so reworded/re-id'd repeats match.
    if (toolName === "ask_user_question") {
      const fps = questionFingerprints(input);
      const isReAsk = (f: string): boolean => {
        for (const prev of this.answeredQuestions) {
          if (questionSimilarity(f, prev) >= QUESTION_SIMILARITY_THRESHOLD) return true;
        }
        return false;
      };
      if (fps.length > 0 && fps.every(isReAsk)) {
        return {
          count: 1,
          refuse: true,
          warn: false,
          kind: "ask_reask",
          message:
            `You already have the user's answer to this question — do not ask it again ` +
            `(even reworded). Act on the answer you received and continue. If the user ` +
            `declined or gave no answer, pick the most reasonable default, note the ` +
            `assumption briefly, and complete the task.`,
        };
      }
    }

    const pk = pathKey(toolName, input);
    let pathCount = 0;
    if (pk) {
      // Distinguish a fold-induced spiral (re-reading ground already read)
      // from legitimate paging (advancing through a large file). Only a window
      // that overlaps an already-read window counts toward the budget; a fresh
      // region is progress and resets the count.
      const req = readWindow(input);
      const prior = this.pathWindows.get(pk) ?? [];
      const overlapping = req !== null && prior.some((w) => windowOverlapFraction(req, w) >= this.pathOverlap);
      if (overlapping) {
        pathCount = (this.pathCounts.get(pk) ?? 0) + 1;
        this.pathCounts.set(pk, pathCount);
      } else {
        pathCount = 1;
        this.pathCounts.set(pk, 1);
        if (req) {
          // Keep a bounded history of recent windows for this path.
          prior.push(req);
          if (prior.length > 12) prior.shift();
          this.pathWindows.set(pk, prior);
        }
      }
    }

    // Decide the outcome. Counts are recorded before deciding so a refused exact
    // repeat keeps refusing; the sequence window records only calls that
    // actually execute, so a refusal cannot poison the window and make follow-up
    // calls with a new approach refuse too.
    let result: DoomLoopCheck;

    // Layer 1: per-signature repetition. Warn comes before layer 2 so the third
    // identical call gets a steer, not a hard refusal from a window hit.
    if (count >= this.refuseAt) {
      result = {
        count,
        refuse: true,
        warn: false,
        kind: "refuse",
        message:
          `doom_loop: you've called ${toolName} with the exact same input ${count} times ` +
          `without making progress. This is almost certainly a loop — STOP and try a ` +
          `fundamentally different approach. Re-read the relevant files, check your ` +
          `assumptions, or ask the user for guidance.`,
      };
    } else if (count >= this.warnAt) {
      result = {
        count,
        refuse: false,
        warn: true,
        kind: "warn",
        message:
          `doom_loop warning: this is the ${count}rd time you're calling ${toolName} with ` +
          `identical input. If the previous calls didn't solve the problem, repeating ` +
          `them won't either. Consider a different approach.`,
      };
    } else {
      // Layer 2: sequence-level (rotating) loop. Refuses by default; `seqRefuse:
      // false` downgrades it to a warn-only steer (the layer-2 counterpart of
      // `refuseAt: 0`) for deployments that prefer never to hard-brake the hot
      // path on a rotating batch.
      const seqHit = this.checkSequence(sig);
      if (seqHit) {
        result = {
          count,
          refuse: this.seqRefuse,
          warn: !this.seqRefuse,
          kind: "seq",
          message:
            `doom_loop: you're repeating a batch of tool calls you already made in the same ` +
            `form (${seqHit} recent calls match earlier ones). You are re-exploring the same ` +
            `ground without making progress. STOP re-calling tools you've already used with ` +
            `the same arguments — use the results you already have, move on to the next step ` +
            `of your plan, or summarize what you've learned so far.`,
        };
      } else if (pk && pathCount >= this.pathWarnAt) {
        result = {
          count,
          refuse: false,
          warn: true,
          kind: "path",
          message:
            `doom_loop warning: you've re-read an OVERLAPPING window of the same file ` +
            `${pathCount} times — you keep re-fetching lines you already have. Reading a ` +
            `NEW (non-overlapping) part of the file is fine; re-reading the same region is ` +
            `not. Use the earlier result (or read_artifact if it was folded) for lines you ` +
            `already saw, or read a different range.`,
        };
      } else {
        result = { count, refuse: false, warn: false, message: "" };
      }
    }

    // Only executed calls enter the rotating-batch history.
    if (!excluded && !result.refuse) this.seq.push(sig);
    return result;
  }

  /** Sequence-level rotating-loop check. Looks at the most recent
   * SEQ_WINDOW signatures and counts how many also appear in the
   * SEQ_WINDOW-window immediately preceding them. The current call must
   * itself repeat an earlier signature: older-window overlap while the model
   * tries a brand-new call is not a loop. Returns the overlap count when it
   * meets SEQ_REPEAT, else 0. */
  private checkSequence(current: string): number {
    const w = this.seqWindow;
    if (this.seq.length + 1 < w * 2) return 0;
    const candidate = [...this.seq, current];
    const recent = candidate.slice(-w);
    const prior = candidate.slice(-w * 2, -w);
    const priorSet = new Set(prior);
    if (!priorSet.has(current)) return 0;
    let overlap = 0;
    for (const s of recent) if (priorSet.has(s)) overlap++;
    return overlap >= this.seqRepeat ? overlap : 0;
  }

  /** Return the current call count for a (tool, input) pair WITHOUT
   * incrementing. */
  peekCount(toolName: string, input: unknown): number {
    const sig = signature(toolName, input);
    return this.counts.get(sig) ?? 0;
  }

  private pendingWarning: string | undefined;

  /** Record a detector warning for the step arbiter. Tool bodies stay clean. */
  noteWarning(message: string): void {
    if (message.trim() !== "") this.pendingWarning = message;
  }

  /** Consume the latest detector warning, if any. */
  takeWarning(): string | undefined {
    const warning = this.pendingWarning;
    this.pendingWarning = undefined;
    return warning;
  }

  /** Record that the questions in an `ask_user_question` call have now been
   * answered, so a later re-ask of the same (or reworded) question is
   * refused by `check`. Called by the tool runner after a successful,
   * non-error ask. */
  markQuestionsAnswered(input: unknown): void {
    for (const fp of questionFingerprints(input)) this.answeredQuestions.add(fp);
  }

  // -------------------------------------------------------------------------
  // Idempotent-call de-duplication cache (delegated to the shared DedupCache
  // so results survive across prompts; see DedupCache above).
  // -------------------------------------------------------------------------

  /** True when this tool is eligible for result replay (idempotent read). */
  isDedupable(toolName: string): boolean {
    return this.cache.isDedupable(toolName);
  }

  /** Return a cached successful result for an identical prior call, if any.
   * `policyVersion` (the permission engine's current version) invalidates
   * results cached under a different permission policy. */
  cachedResult(toolName: string, input: unknown, policyVersion?: number): { content: string; artifactRef?: string | undefined } | undefined {
    return this.cache.cachedResult(toolName, input, policyVersion);
  }

  /** Whether the cache hit was path-keyed (different window) vs exact. */
  cachedResultKind(toolName: string, input: unknown, policyVersion?: number): "exact" | "path" | null {
    return this.cache.cachedResultKind(toolName, input, policyVersion);
  }

  /** Record a successful result so a future identical call can replay it.
   * `policyVersion` is the version the call's permission decision was made under. */
  recordResult(
    toolName: string,
    input: unknown,
    result: {
      content: string;
      artifactRef?: string | undefined;
      isError?: boolean | undefined;
    },
    policyVersion?: number,
  ): void {
    this.cache.recordResult(toolName, input, result, policyVersion);
  }

  /** A tool that can change the workspace ran: cached reads are stale, and
   * re-reading a file after editing it is progress, not a loop. */
  noteMutation(): void {
    this.cache.clear();
    this.pathCounts.clear();
    this.pathWindows.clear();
    for (const sig of [...this.counts.keys()]) {
      const tool = sig.slice(0, sig.indexOf("::"));
      if (this.cache.isDedupable(tool)) this.counts.delete(sig);
    }
  }

  /** A successful edit/write is durable progress: a verification command that
   * repeats after it is a fresh attempt, not a loop. Clear every other call's
   * repetition count and the sequence window, while keeping the editing
   * call's own count so repeated no-op edits still trip the exact-repeat
   * layer. */
  noteProgress(toolName?: string, input?: unknown): void {
    this.noteMutation();
    const keep = toolName !== undefined && input !== undefined ? signature(toolName, input) : undefined;
    for (const sig of [...this.counts.keys()]) {
      if (sig !== keep) this.counts.delete(sig);
    }
    this.seq.length = 0;
  }

  /** Reset all counters (e.g. at the start of a new run). Does NOT clear the
   * shared result cache — that is intentionally persistent across prompts. */
  reset(): void {
    this.counts.clear();
    this.seq.length = 0;
    this.pathCounts.clear();
    this.pathWindows.clear();
    this.answeredQuestions.clear();
  }
}

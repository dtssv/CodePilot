/** Row-array mechanics shared by the transcript projection engine. */

import type { ImageAttachment } from "@codepilot/contracts";
import type {
  SkeletonRowContext,
  TranscriptProjectionAdapter,
  TranscriptRowSkeleton,
  ToolSkeleton,
} from "./transcriptProjectionTypes.js";

// ---------------------------------------------------------------------------
// Position index + transient-row counting, keyed by rows-array identity.
// Backward scans for a message/tool id cost O(n) per lookup and the
// transient-cleanup filter scan costs O(n) per message/tool event — both fire
// per event, making long-transcript folds quadratic. The metadata maps id →
// position and counts transient rows, is built lazily on the first lookup
// that the short backward scan cannot answer (building costs one full scan —
// the same cost the lookup would have paid anyway — so lazy construction
// never wastes work), and is maintained incrementally by the engine's own
// mutation points below.
//
// Live-mode folds copy the array per event, so the metadata TRAVELS: copy
// paths transfer ownership from source to copy in O(1) (delete the source
// key, install on the copy) instead of rebuilding. One consequence: if a
// host folds the same source array twice (a discarded concurrent render,
// a double-invoked reducer), the second fold finds no metadata and lazily
// rebuilds — correct, just one scan slower.
//
// Rows arrays are engine-owned: the projection mutates or copies them only
// through this module, and hosts must treat them as read-only — an
// externally mutated array can stale the metadata. Two cheap detectors bound
// that blast radius: a length mismatch or a position-validation mismatch
// both trigger a full rebuild, so a stale entry can never produce a wrong
// answer for long.
// ---------------------------------------------------------------------------

interface TranscriptRowMeta {
  msg: Map<string, number>;
  tool: Map<string, number>;
 /** rows.length when the metadata was last built or maintained. */
  len: number;
 /** Rows the transient cleanup would remove (retry banners and recoverable
  * rate-limit errors). Zero means prepareRows can skip its filter scan. */
  transients: number;
}

const rowMeta = new WeakMap<object, TranscriptRowMeta>();

/** Rows near the tail answer most tool-result/delta lookups in a handful of
 * steps; scanning them directly is cheaper than building the index. Only a
 * scan that runs off this window pays for indexed lookup. */
const SCAN_WINDOW = 64;

/** The transient-cleanup predicate, on skeletons: retry banners and
 * recoverable rate-limit error rows. Must agree exactly with the row-level
 * predicate in clearTransientProjectionRows, or the count lies. */
function isTransientSkeleton(skeleton: TranscriptRowSkeleton): boolean {
  if (skeleton.kind === "retry") return true;
  return (
    skeleton.kind === "error" &&
    skeleton.recoverable === true &&
    isTransientRateLimitMessage(skeleton.message)
  );
}

function buildMeta<R, P>(rows: R[], adapter: TranscriptProjectionAdapter<R, P>): TranscriptRowMeta {
  const meta: TranscriptRowMeta = { msg: new Map(), tool: new Map(), len: rows.length, transients: 0 };
  for (let i = 0; i < rows.length; i++) {
    const skeleton = adapter.toSkeleton(rows[i]!);
    if (!skeleton) continue;
    if (skeleton.kind === "message") meta.msg.set(skeleton.message.id, i);
    else if (skeleton.kind === "tool") meta.tool.set(skeleton.tool.id, i);
    if (isTransientSkeleton(skeleton)) meta.transients++;
  }
  rowMeta.set(rows as unknown as object, meta);
  return meta;
}

/** Read the metadata for a rows array, rebuilding when the length proves
 * external drift. */
function metaFor<R, P>(rows: R[], adapter: TranscriptProjectionAdapter<R, P>): TranscriptRowMeta {
  const existing = rowMeta.get(rows as unknown as object);
  if (existing && existing.len === rows.length) return existing;
  return buildMeta(rows, adapter);
}

/** Move the metadata ownership from a source array to its copy. The copy
 * shares the source's rows in the same positions, so the metadata describes
 * it exactly; the source is left without metadata (a later lookup on it
 * lazily rebuilds). Callers fix up len/entries for the mutation itself. */
function carryMeta<R>(src: R[], dst: R[]): void {
  const meta = rowMeta.get(src as unknown as object);
  if (!meta) return;
  rowMeta.delete(src as unknown as object);
  rowMeta.set(dst as unknown as object, meta);
}

/** Record an appended row's skeleton in the metadata when one exists. */
function indexAppendedSkeleton<R>(rows: R[], skeleton: TranscriptRowSkeleton, index: number): void {
  const meta = rowMeta.get(rows as unknown as object);
  if (!meta) return;
  if (skeleton.kind === "message") meta.msg.set(skeleton.message.id, index);
  else if (skeleton.kind === "tool") meta.tool.set(skeleton.tool.id, index);
  if (isTransientSkeleton(skeleton)) meta.transients++;
  meta.len = rows.length;
}

/** Record an in-place rewritten row. Position is unchanged; the id mapping
 * is rewritten defensively. Transient bookkeeping cannot be reconciled
 * blindly here (the previous row may or may not have been counted), so a
 * write involving a transient-kind row on either side drops the metadata —
 * the next lookup rebuilds it exactly. In the projection's own behavior
 * writes never target transient rows, so this is insurance, not a cost. */
function indexWrittenSkeleton<R>(
  rows: R[],
  skeleton: TranscriptRowSkeleton,
  index: number,
  previousSkeleton: TranscriptRowSkeleton | undefined,
): void {
  const meta = rowMeta.get(rows as unknown as object);
  if (!meta) return;
  if (isTransientSkeleton(skeleton) || (previousSkeleton !== undefined && isTransientSkeleton(previousSkeleton))) {
    rowMeta.delete(rows as unknown as object);
    return;
  }
  if (skeleton.kind === "message") meta.msg.set(skeleton.message.id, index);
  else if (skeleton.kind === "tool") meta.tool.set(skeleton.tool.id, index);
}

/** Validate an indexed position against the live row; a mismatch means the
 * index drifted (pathological write or external mutation) — rebuild once and
 * answer from the fresh index, which is correct by construction. */
function lookupIndexedPosition<R, P>(
  rows: R[],
  id: string,
  kind: "message" | "tool",
  adapter: TranscriptProjectionAdapter<R, P>,
): number {
  const meta = metaFor(rows, adapter);
  const map = kind === "message" ? meta.msg : meta.tool;
  const validate = (p: number): boolean => {
    const row = rows[p];
    if (row === undefined) return false;
    const skeleton = adapter.toSkeleton(row);
    if (skeleton?.kind !== kind) return false;
    return kind === "message"
      ? (skeleton as Extract<TranscriptRowSkeleton, { kind: "message" }>).message.id === id
      : (skeleton as Extract<TranscriptRowSkeleton, { kind: "tool" }>).tool.id === id;
  };
  const hit = map.get(id);
  if (hit !== undefined) {
    if (validate(hit)) return hit;
    const rebuilt = buildMeta(rows, adapter);
    const rehit = (kind === "message" ? rebuilt.msg : rebuilt.tool).get(id);
    return rehit !== undefined && validate(rehit) ? rehit : -1;
  }
  return -1;
}

export function isTransientRateLimitMessage(message: string): boolean {
  return /\b429\b|\b529\b|rate.?limit|too many requests|overloaded|sustaining heavy rate-limiting|tokens?\s*limit|quota.?exceed|访问限制|tpm/i.test(
    message,
  );
}

/** Remove retry/rate-limit banners using the host's scrollback capability. */
export function clearTransientProjectionRows<R, P>(
  rows: R[],
  adapter: TranscriptProjectionAdapter<R, P>,
): R[] {
  const transient = (row: R): boolean => {
    const skeleton = adapter.toSkeleton(row);
    return skeleton !== undefined && isTransientSkeleton(skeleton);
  };
  if (adapter.policy.cleanupTransient === "everywhere") {
    const next = rows.filter((row) => !transient(row));
    return next.length === rows.length ? rows : next;
  }
  let end = rows.length;
  while (end > 0 && transient(rows[end - 1]!)) end--;
  return end === rows.length ? rows : rows.slice(0, end);
}

export function appendRow<R>(rows: R[], row: R, replay: boolean): R[] {
  if (replay) {
    rows.push(row);
    return rows;
  }
  const next = [...rows, row];
  carryMeta(rows, next);
  return next;
}

export function appendSkeleton<R, P>(
  rows: R[],
  skeleton: TranscriptRowSkeleton,
  adapter: TranscriptProjectionAdapter<R, P>,
  context: SkeletonRowContext<P, R>,
  at = context.at,
): R[] {
  const row = adapter.fromSkeleton(skeleton, { ...context, at, previous: undefined });
  if (row === undefined) return rows;
  const next = appendRow(rows, row, context.replay);
  // Maintenance targets the returned array: in-place (replay) and carried
  // copy (live) both hold their metadata under the returned array's identity.
  indexAppendedSkeleton(next, skeleton, next.length - 1);
  return next;
}

/** Insert a row before `index`. Later lookups rebuild the position index,
 * because every row at or after the insertion point shifts by one. */
export function insertSkeleton<R, P>(
  rows: R[],
  index: number,
  skeleton: TranscriptRowSkeleton,
  adapter: TranscriptProjectionAdapter<R, P>,
  context: SkeletonRowContext<P, R>,
  at = context.at,
): R[] {
  if (index < 0 || index > rows.length) return rows;
  const row = adapter.fromSkeleton(skeleton, { ...context, at, previous: undefined });
  if (row === undefined) return rows;
  let next: R[];
  if (context.replay) {
    rows.splice(index, 0, row);
    next = rows;
  } else {
    next = rows.slice();
    next.splice(index, 0, row);
    carryMeta(rows, next);
  }
  rowMeta.delete(next as unknown as object);
  return next;
}

export function writeSkeleton<R, P>(
  rows: R[],
  index: number,
  skeleton: TranscriptRowSkeleton,
  adapter: TranscriptProjectionAdapter<R, P>,
  context: SkeletonRowContext<P, R>,
  at = context.at,
): R[] {
  const previous = rows[index];
  if (previous === undefined) return rows;
  const row = adapter.fromSkeleton(skeleton, { ...context, at, previous });
  if (row === undefined) return rows;
  const previousSkeleton = adapter.toSkeleton(previous);
  if (context.replay) {
    rows[index] = row;
    indexWrittenSkeleton(rows, skeleton, index, previousSkeleton);
    return rows;
  }
  const next = rows.slice();
  next[index] = row;
  carryMeta(rows, next);
  indexWrittenSkeleton(next, skeleton, index, previousSkeleton);
  return next;
}

export function prepareRows<R, P>(
  rows: R[],
  adapter: TranscriptProjectionAdapter<R, P>,
  replay: boolean,
): R[] {
  if (replay) return rows;
  // Fast path: exact transient bookkeeping says there is nothing to clean,
  // so the filter scan would re-discover emptiness at full-array cost once
  // per message/tool event. Arrays without metadata fall back to the scan —
  // the metadata appears with the first indexed lookup and travels forward.
  const meta = rowMeta.get(rows as unknown as object);
  if (meta && meta.len === rows.length && meta.transients === 0) return rows;
  return clearTransientProjectionRows(rows, adapter);
}

export function skeletonAt<R, P>(
  rows: R[],
  index: number,
  adapter: TranscriptProjectionAdapter<R, P>,
): TranscriptRowSkeleton | undefined {
  const row = rows[index];
  return row === undefined ? undefined : adapter.toSkeleton(row);
}

export function findLastSkeletonIndex<R, P>(
  rows: R[],
  adapter: TranscriptProjectionAdapter<R, P>,
  predicate: (skeleton: TranscriptRowSkeleton) => boolean,
): number {
  for (let i = rows.length - 1; i >= 0; i--) {
    const skeleton = skeletonAt(rows, i, adapter);
    if (skeleton && predicate(skeleton)) return i;
  }
  return -1;
}

export function findLastToolIndex<R, P>(
  rows: R[],
  id: string,
  adapter: TranscriptProjectionAdapter<R, P>,
): number {
  return findLastByIdWithIndex(rows, id, "tool", adapter);
}

export function findLastMessageIndex<R, P>(
  rows: R[],
  id: string,
  adapter: TranscriptProjectionAdapter<R, P>,
): number {
  return findLastByIdWithIndex(rows, id, "message", adapter);
}

/** Two-tier lookup: the tail window directly (most live lookups land there
 * in a few steps), the position index beyond it. The window scan and the
 * index answer the same question — last position of a row carrying this id
 * of this kind — so a hit inside the window is always the correct answer,
 * and a window miss followed by an indexed hit is correct because the index
 * covers the whole array. Metadata travels with the copy chain, so arrays
 * produced by live folds are indexed exactly like replay arrays. */
function findLastByIdWithIndex<R, P>(
  rows: R[],
  id: string,
  kind: "message" | "tool",
  adapter: TranscriptProjectionAdapter<R, P>,
): number {
  const matches = (skeleton: TranscriptRowSkeleton | undefined): boolean =>
    skeleton?.kind === kind &&
    (kind === "message"
      ? (skeleton as Extract<TranscriptRowSkeleton, { kind: "message" }>).message.id === id
      : (skeleton as Extract<TranscriptRowSkeleton, { kind: "tool" }>).tool.id === id);
  const windowStart = Math.max(0, rows.length - SCAN_WINDOW);
  for (let i = rows.length - 1; i >= windowStart; i--) {
    if (matches(skeletonAt(rows, i, adapter))) return i;
  }
  if (windowStart === 0) return -1; // the window covered the whole array
  return lookupIndexedPosition(rows, id, kind, adapter);
}

export function finishToolSkeleton(
  tool: ToolSkeleton,
  result: {
    content: string;
    isError?: boolean;
    artifactRef?: string;
    images?: ImageAttachment[];
  },
  at: number,
): ToolSkeleton {
  return {
    ...tool,
    status: result.isError ? "error" : "ok",
    result: result.content,
    artifactRef: result.artifactRef,
    images: result.images,
    liveOutput: undefined,
    inputStream: undefined,
    finishedAt: at,
  };
}

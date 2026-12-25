/** Resolve-backed existence knowledge for transcript path references.
 *
 * The transcript renders a path as a clickable preview link only when this
 * layer has proven it resolves to an existing file — the affordance and the
 * resolution are the same decision, so a rendered link cannot lead to
 * ENOENT (short of the file being deleted after the check). Before the proof
 * arrives the reference renders as plain code; genuinely nonexistent mentions
 * (hallucinated paths, dotted identifiers like `os.homedir`, version numbers)
 * never become links at all.
 *
 * Resolutions are cached per (cwd, path): positive entries live for the
 * session (a deleted file is the documented exception), negative entries
 * expire quickly so a file the agent writes after first mentioning it still
 * becomes a link on later renders. Concurrent lookups of the same key share
 * one RPC. Distinct keys share a small concurrency window so opening a long
 * transcript cannot flood the server's in-flight request cap. */

import type { CodepilotClient } from "../protocol/client.js";

export interface ResolvedPath {
  exists: boolean;
  /** Server-resolved workspace-relative (or absolute) path — open THIS, not
   * the original string: the basename fallback may have found the real file
   * under a deeper or different root. */
  path: string;
  absolute: string;
}

const NEGATIVE_TTL_MS = 30_000;
/** Stay well under the server's per-connection in-flight request cap (64). */
const MAX_CONCURRENT_RESOLVES = 6;

interface CacheEntry {
  result: ResolvedPath | null;
  at: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<ResolvedPath | null>>();

let scopeEpoch = 0;
let activeResolves = 0;
const resolveWaiters: Array<() => void> = [];

function key(cwd: string | undefined, path: string): string {
  return `${cwd ?? ""}\n${path}`;
}

function cached(k: string): ResolvedPath | null | undefined {
  const hit = cache.get(k);
  if (!hit) return undefined;
  if (!hit.result?.exists && Date.now() - hit.at > NEGATIVE_TTL_MS) {
    cache.delete(k);
    return undefined;
  }
  return hit.result;
}

function wakeResolveWaiters(all = false): void {
  if (all) {
    const waiters = resolveWaiters.splice(0);
    for (const waiter of waiters) waiter();
    return;
  }
  resolveWaiters.shift()?.();
}

async function withResolveSlot<T>(epoch: number, fn: () => Promise<T>): Promise<T | undefined> {
  for (;;) {
    if (epoch !== scopeEpoch) {
      // A waiter that bails without taking a slot must pass the wake-up on,
      // or later lookups stall until an unrelated RPC happens to finish.
      wakeResolveWaiters();
      return undefined;
    }
    if (activeResolves < MAX_CONCURRENT_RESOLVES) {
      activeResolves += 1;
      break;
    }
    await new Promise<void>((resolve) => {
      resolveWaiters.push(resolve);
    });
  }
  try {
    if (epoch !== scopeEpoch) return undefined;
    return await fn();
  } finally {
    activeResolves -= 1;
    wakeResolveWaiters();
  }
}

/** Drop queued path lookups from a previous transcript. In-flight RPCs still
 * finish, but their waiters from the old view are ignored by the caller. */
export function resetPathResolutionScope(): void {
  scopeEpoch += 1;
  inflight.clear();
  wakeResolveWaiters(true);
}

/** Resolve one referenced path through the server's workspace oracle
 * (direct stat + basename fallback), cached and deduped. Returns null when
 * the RPC itself fails — the caller treats unknown as not-proven, so the
 * reference stays plain rather than gambling on a broken link. */
export function resolveWorkspacePathCached(
  client: CodepilotClient,
  cwd: string | undefined,
  path: string,
): Promise<ResolvedPath | null> {
  const k = key(cwd, path);
  const hit = cached(k);
  if (hit !== undefined) return Promise.resolve(hit);
  const pending = inflight.get(k);
  if (pending) return pending;
  const epoch = scopeEpoch;
  const task: Promise<ResolvedPath | null> = withResolveSlot(epoch, () =>
    client.resolveWorkspace(path, cwd),
  )
    .then((r): ResolvedPath | null => {
      if (!r || epoch !== scopeEpoch) return null;
      return { exists: r.exists, path: r.path, absolute: r.absolute };
    })
    .catch(() => null)
    .then((result) => {
      if (inflight.get(k) === task) inflight.delete(k);
      // RPC failure is not cacheable knowledge — retry next time rather than
      // pinning a momentary disconnect into a 30s negative.
      if (result !== null && epoch === scopeEpoch) cache.set(k, { result, at: Date.now() });
      return result;
    });
  inflight.set(k, task);
  return task;
}

/** Test hook: drop every cached entry and forget in-flight dedup state. */
export function clearPathResolutionCache(): void {
  cache.clear();
  inflight.clear();
  scopeEpoch = 0;
  activeResolves = 0;
  wakeResolveWaiters(true);
}

// Per-session backing for the codemode script store (`store`/`load` in
// code_mode scripts). One JSON file per session under the project state root,
// written atomically; concurrent writers within this process serialize through
// a per-path promise chain. Keys are scoped to the session — a forked session
// starts from a copy of the parent's store taken at fork time (see
// session-fork.ts), matching branch-scope semantics: shared root history,
// divergent writes.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { projectStatePath } from "@codepilot/platform/projectState.js";

function sanitizeSessionId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120) || "session";
}

/** Absolute path of the store file for one session. */
export function codeModeStorePath(cwd: string, sessionId: string): string {
  return join(projectStatePath(cwd, "codemode-store"), `${sanitizeSessionId(sessionId)}.json`);
}

/** Causal envelope: `seq` counts every successful execution in the session
 * (writing or not), each entry carries the ordinal of the execution that last
 * touched it. Deletes are tombstones keeping the deleted value and the ordinal
 * of the write that produced it — a fork at a transcript cutoff can then
 * reconstruct the store as it stood at that cutoff: post-cutoff writes drop,
 * post-cutoff deletes either restore the pre-cutoff value (when that value
 * itself predates the cutoff) or drop with it. Legacy flat snapshots read as
 * ordinal 0 — always retained, since nothing better can be known. */
interface CausalEntry {
  v: unknown;
  w: number;
  del?: boolean | undefined;
  /** Older states of this key, newest first, bounded — point-forks reach back
   * a handful of executions in practice; a fork deeper than the chain degrades
   * toward pre-causal semantics rather than resurrecting false state. */
  prev?: Array<{ v: unknown; w: number; del?: boolean | undefined }> | undefined;
}

interface CausalStore {
  seq: number;
  entries: Record<string, CausalEntry>;
}

const CHAIN_DEPTH = 8;

function parseStore(parsed: unknown): CausalStore {
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const o = parsed as Record<string, unknown>;
    if (typeof o.seq === "number" && o.entries && typeof o.entries === "object") {
      return o as unknown as CausalStore;
    }
    // Legacy flat snapshot: values at top level, no causality — ordinal zero.
    const entries: CausalStore["entries"] = {};
    for (const [k, v] of Object.entries(o)) entries[k] = { v, w: 0 };
    return { seq: 0, entries };
  }
  return { seq: 0, entries: {} };
}

/** Read the causal envelope. Missing or corrupt files read as empty — a
 * torn write must never break the session that owns it. */
export async function readCausalStore(cwd: string, sessionId: string): Promise<CausalStore> {
  try {
    return parseStore(JSON.parse(await readFile(codeModeStorePath(cwd, sessionId), "utf-8")));
  } catch {
    return { seq: 0, entries: {} };
  }
}

/** Read the full store snapshot (live keys only — tombstones hidden). */
export async function readCodeModeStore(cwd: string, sessionId: string): Promise<Record<string, unknown>> {
  const causal = await readCausalStore(cwd, sessionId);
  const out: Record<string, unknown> = {};
  for (const [k, e] of Object.entries(causal.entries)) {
    if (!e.del) out[k] = e.v;
  }
  return out;
}

// Read-modify-write must not interleave within a process: two parallel
// codemode executions in one session could otherwise lose each other's keys.
const chains = new Map<string, Promise<void>>();

/**
 * Apply one execution's writes: keys in `set` are written, keys in `del`
 * removed. On success the writes become visible to later executions; a failed
 * script never reaches here, so writes are transactional per execution.
 */
export async function applyCodeModeStoreWrites(cwd: string, sessionId: string, set: Record<string, unknown>, del: string[]): Promise<void> {
  const path = codeModeStorePath(cwd, sessionId);
  const run = (chains.get(path) ?? Promise.resolve()).then(async () => {
    const causal = await readCausalStore(cwd, sessionId);
    causal.seq += 1;
    for (const key of del) {
      const prior = causal.entries[key];
      const chain: Array<{ v: unknown; w: number; del?: boolean | undefined }> = prior
        ? [{ v: prior.v, w: prior.w, del: prior.del }, ...(prior.prev ?? [])]
        : [];
      causal.entries[key] = {
        v: undefined,
        w: causal.seq,
        del: true,
        prev: chain.slice(0, CHAIN_DEPTH),
      };
    }
    for (const [key, v] of Object.entries(set)) {
      const prior = causal.entries[key];
      const chain: Array<{ v: unknown; w: number; del?: boolean | undefined }> = prior
        ? [{ v: prior.v, w: prior.w, del: prior.del }, ...(prior.prev ?? [])]
        : [];
      causal.entries[key] = {
        v,
        w: causal.seq,
        prev: chain.slice(0, CHAIN_DEPTH),
      };
    }
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    await writeFile(tmp, JSON.stringify(causal), "utf-8");
    await rename(tmp, path);
  });
  // The chain continues even when one write fails — a disk error must not
  // wedge every later execution in this session.
  chains.set(
    path,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  await run;
}

/** Project the causal store as it stood after `cutoff` executions: entries
 * last touched later drop; tombstones younger than the cutoff restore their
 * value when that value predates the cutoff, otherwise vanish. Entries with
 * ordinal 0 (legacy, uncaused) always survive — nothing better can be known. */
export function projectStoreAtCutoff(causal: CausalStore, cutoff: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, e] of Object.entries(causal.entries)) {
    const states = [{ v: e.v, w: e.w, del: e.del }, ...(e.prev ?? [])];
    const at = states.find((st) => st.w <= cutoff);
    if (at && !at.del) out[k] = at.v;
  }
  return out;
}

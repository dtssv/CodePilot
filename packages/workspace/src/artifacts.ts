// Artifact store: spill large tool results to disk under
// `~/.codepilot/projects/<hash>/artifacts/` so the model's context stays
// small. The store returns a reference id that can be passed back to
// read_artifact.

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, readdir, rename, stat, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

export class ArtifactStore {
  constructor(public readonly rootDir: string) {}

  async init(): Promise<void> {
    await mkdir(this.rootDir, { recursive: true });
  }

  /** Normalise a ref ("art_<hash>" or a bare hash) to the bare hash, or null
   * when it is not a valid artifact reference. */
  static hashOf(ref: string): string | null {
    const hash = ref.startsWith("art_") ? ref.slice(4) : ref;
    return /^[a-f0-9]{16,128}$/.test(hash) ? hash : null;
  }

  private pathFor(ref: string): string {
    // Accept either a raw hash or a "art_<hash>" id; normalise to bare hash.
    const hash = ArtifactStore.hashOf(ref);
    if (!hash) {
      throw new Error(`Invalid artifact reference: ${ref}`);
    }
    return join(this.rootDir, `${hash}.txt`);
  }

  async write(content: string | Uint8Array, hint?: string): Promise<string> {
    await this.init();
    const buf = typeof content === "string" ? Buffer.from(content, "utf-8") : Buffer.from(content);
    const hash = createHash("sha256").update(buf).digest("hex");
    // Publish atomically: the store is content-addressed and shared across
    // sessions, so a reader resolving a ref must never observe a torn write.
    // tmp+rename makes the hash-named file appear whole or not at all.
    const target = this.pathFor(hash);
    // Content-addressed: an existing target already holds exactly these bytes
    // (rename is atomic, so presence implies completeness). Publishing again is
    // a no-op — and on Windows rename-over-existing fails outright with EPERM,
    // so the skip is what makes concurrent or repeated stores of the same
    // content correct there.
    try {
      await stat(target);
      return `art_${hash}`;
    } catch {
      /* absent — publish below */
    }
    const tmp = `${target}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    await writeFile(tmp, buf);
    try {
      await rename(tmp, target);
    } catch (err) {
      // Lost a concurrent publish race: the winner's rename landed first, and
      // content addressing makes its bytes identical to ours. Drop the tmp and
      // treat the store as written; any other failure rethrows.
      try {
        await stat(target);
        await unlink(tmp).catch(() => undefined);
        return `art_${hash}`;
      } catch {
        await unlink(tmp).catch(() => undefined);
        throw err;
      }
    }
    // Store metadata sidecar (best-effort).
    if (hint) {
      try {
        const metaTarget = `${target}.meta`;
        const metaTmp = `${metaTarget}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
        await writeFile(metaTmp, JSON.stringify({ hint }), "utf-8");
        await rename(metaTmp, metaTarget);
      } catch {
        /* ignore */
      }
    }
    return `art_${hash}`;
  }

  /**
   * Serialise a JSON value, write it, and return the artifact reference and byte
   * count. Pretty-printed so the artifact file is diff-friendly on inspection.
   */
  async writeJson(value: unknown, hint?: string): Promise<{ ref: string; bytes: number }> {
    const text = JSON.stringify(value, null, 2);
    const ref = await this.write(text, hint);
    return { ref, bytes: Buffer.byteLength(text, "utf-8") };
  }

  async read(ref: string): Promise<string> {
    try {
      const buf = await readFile(this.pathFor(ref));
      return buf.toString("utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        const evicted = await this.evictionInfo(ref);
        if (evicted) {
          throw new Error(`artifact unavailable: ${ref} was evicted for capacity at ${evicted.evictedAt} — re-run the producer`);
        }
        throw new Error(`artifact unavailable: ${ref} was reclaimed or never existed`);
      }
      throw err;
    }
  }

  /** Capacity-eviction tombstone path. Sibling sidecar like `.meta`; `.txt`-only
   * listing already excludes it from the GC candidate set. */
  private tombstonePathFor(ref: string): string {
    return `${this.pathFor(ref)}.evicted`;
  }

  /** Read the capacity-eviction tombstone for a ref, or null when absent or
   * unreadable. Fail-soft — a corrupt tombstone degrades to the generic
   * "reclaimed or never existed" message, never a crash. */
  async evictionInfo(ref: string): Promise<{ reason: string; evictedAt: string } | null> {
    try {
      const raw = await readFile(this.tombstonePathFor(ref), "utf-8");
      const parsed = JSON.parse(raw) as {
        reason?: unknown | undefined;
        evictedAt?: unknown | undefined;
      };
      if (typeof parsed.reason !== "string" || typeof parsed.evictedAt !== "string") return null;
      return { reason: parsed.reason, evictedAt: parsed.evictedAt };
    } catch {
      return null;
    }
  }

  /** Evict for capacity: remove content but leave a tombstone so readers can
   * tell "evicted for capacity" apart from "never existed". Returns reclaimed
   * bytes. Fail-soft like remove(). */
  async evictWithTombstone(ref: string, reason: string, now?: number): Promise<number> {
    const reclaimed = await this.remove(ref);
    try {
      const tombstone = JSON.stringify({
        reason,
        evictedAt: new Date(now ?? Date.now()).toISOString(),
      });
      await writeFile(this.tombstonePathFor(ref), tombstone, "utf-8");
    } catch {
      /* tombstone is best-effort: losing it degrades the error message only */
    }
    return reclaimed;
  }

  /** Remove stale tombstones (refs long gone). Capacity bookkeeping must not
   * itself grow without bound. Returns count pruned. Fail-soft. */
  async pruneTombstones(olderThanMs: number, now?: number): Promise<number> {
    let pruned = 0;
    try {
      const names = await readdir(this.rootDir);
      const cutoff = (now ?? Date.now()) - olderThanMs;
      for (const n of names) {
        if (!n.endsWith(".evicted")) continue;
        try {
          const p = join(this.rootDir, n);
          const st = await stat(p);
          if (st.mtimeMs < cutoff) {
            await unlink(p).catch(() => undefined);
            pruned += 1;
          }
        } catch {
          /* single-entry failure never aborts the pass */
        }
      }
    } catch {
      /* store dir unreadable — nothing to prune */
    }
    return pruned;
  }

  /** Byte size of the stored artifact, or null when absent/invalid. Fail-soft:
   * records the full-payload size in a content_replacement audit event without
   * re-reading the content. */
  async size(ref: string): Promise<number | null> {
    try {
      const st = await stat(this.pathFor(ref));
      return st.size;
    } catch {
      return null;
    }
  }

  /** All artifact refs ("art_<hash>") currently stored. Used by GC to diff the
   * on-disk set against the set still referenced by live sessions. Fail-soft:
   * returns [] when the store dir is missing/unreadable. */
  async list(): Promise<string[]> {
    try {
      const names = await readdir(this.rootDir);
      const out: string[] = [];
      for (const n of names) {
        if (!n.endsWith(".txt")) continue; // skip .meta sidecars and others
        const hash = n.slice(0, -4);
        if (/^[a-f0-9]{16,128}$/.test(hash)) out.push(`art_${hash}`);
      }
      return out;
    } catch {
      return [];
    }
  }
  /** Modification time of the artifact's data file, or null when missing —
   * GC uses it for youth protection against the write→reference race. */
  async mtimeMs(ref: string): Promise<number | null> {
    try {
      return (await stat(this.pathFor(ref))).mtimeMs;
    } catch {
      return null;
    }
  }

  /** Delete an artifact (and its .meta sidecar). Returns the bytes reclaimed
   * (0 when the artifact was already gone). Fail-soft. Used by GC only — never
   * delete an artifact still referenced by a live session. */
  async remove(ref: string): Promise<number> {
    let reclaimed = 0;
    try {
      const p = this.pathFor(ref);
      try {
        const st = await stat(p);
        reclaimed = st.size;
      } catch {
        /* already gone */
      }
      await unlink(p).catch(() => undefined);
      await unlink(`${p}.meta`).catch(() => undefined);
    } catch {
      /* invalid ref — nothing to do */
    }
    return reclaimed;
  }

  /** Read and JSON-parse an artifact. Throws if parsing fails. */
  async readJson<T = unknown>(ref: string): Promise<T> {
    const text = await this.read(ref);
    return JSON.parse(text) as T;
  }

  /** Resolve a path that may be inside the workspace. */
  resolve(p: string): string {
    return resolve(p);
  }
}

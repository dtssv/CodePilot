// Hash-based re-approval trust stores: the shared mechanism behind MCP-server
// and plugin content trust. A store persists `name → approved content hash`
// as JSON; trust is exact-match against the current hash — no record means
// untrusted (first appearance is not consent), a mismatch means the content
// changed since approval. Fail-soft only in the I/O sense: a missing or
// corrupt file loads as empty (nothing trusted yet), never fail-open.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { canonicalJson } from "@codepilot/contracts/canonicalJson.js";

/** Deterministic JSON stringify with sorted object keys (arrays keep order).
 * Trust files use the shared canonical form so approval hashes are stable
 * across every producer of the same logical value. */
export function stableStringify(value: unknown): string {
  return canonicalJson(value);
}

/** Persisted `name → hash` map under a domain-specific top-level JSON key
 * (the key is part of the on-disk contract — existing trust files stay valid
 * only because each domain keeps its own). */
export class HashTrustStore {
  private hashes: Map<string, string> | null = null;

  constructor(
    private readonly trustFile: string,
    private readonly fileKey: string,
  ) {}

  /** Load the trusted hashes. Safe to call repeatedly; re-reads the file. */
  async load(): Promise<void> {
    this.hashes = new Map();
    try {
      const text = await readFile(this.trustFile, "utf-8");
      const data = JSON.parse(text) as Record<string, Record<string, string>>;
      for (const [name, hash] of Object.entries(data[this.fileKey] ?? {})) {
        if (typeof hash === "string" && hash.length > 0) this.hashes.set(name, hash);
      }
    } catch {
      /* missing/corrupt → empty (nothing trusted yet; never fail-open) */
    }
  }

  /** The recorded hash for a name, or null when none (never approved). */
  recorded(name: string): string | null {
    return this.hashes?.get(name) ?? null;
  }

  /** Trusted iff a hash is recorded AND matches the current content hash.
   * No record → untrusted (first appearance is not consent); a mismatch →
   * untrusted (content changed since approval). */
  isTrusted(name: string, currentHash: string): boolean {
    return this.hashes?.get(name) === currentHash;
  }

  /** Record (or update) a name's approved hash and persist. */
  async record(name: string, hash: string): Promise<void> {
    if (!this.hashes) await this.load();
    this.hashes!.set(name, hash);
    await this.persist();
  }

  /** Drop a name's recorded hash (e.g. on removal) and persist. */
  async forget(name: string): Promise<void> {
    if (!this.hashes) await this.load();
    if (this.hashes!.delete(name)) await this.persist();
  }

  private async persist(): Promise<void> {
    const entries: Record<string, string> = {};
    for (const [name, hash] of this.hashes ?? []) entries[name] = hash;
    await mkdir(dirname(this.trustFile), { recursive: true });
    await writeFile(this.trustFile, JSON.stringify({ [this.fileKey]: entries }, null, 2), "utf-8");
  }
}

// Plugin content-trust: hash-based re-approval gate. Hashes the sensitive
// manifest parts (hooks/mcp/runtime) plus runtime module file bytes at
// consent; on load, a mismatch skips hooks / MCP / runtime / skills until
// re-confirmed. No recorded hash → not gated (legacy-compatible).

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { PluginManifest } from "./types.js";

/** Default trust-file path: `~/.codepilot/plugins/.trust.json`. */
export function defaultPluginTrustPath(): string {
  return join(homedir(), ".codepilot", "plugins", ".trust.json");
}

/**
 * Resolve the relative runtime module path from a manifest `runtime` field.
 */
export function runtimeModuleRelPath(
  runtime: PluginManifest["runtime"],
): string | undefined {
  if (runtime == null) return undefined;
  if (typeof runtime === "string") return runtime;
  return typeof runtime.module === "string" ? runtime.module : undefined;
}

/**
 * Complete content fingerprint of the plugin tree: every regular file's bytes
 * and every symlink's target text, keyed by path. Approval must cover the
 * whole tree — the runtime module can import siblings, hooks reference script
 * files, and MCP servers point at executables inside the plugin, so hashing
 * only the entry module left every one of those bytes outside the trust
 * decision. Symlinks hash as their target text rather than followed content,
 * keeping the fingerprint inside the tree. No entry cap: a truncated hash is
 * a bypassable hash.
 */
function pluginTreeContentHash(pluginPath: string): string {
  const hash = createHash("sha256");
  const entries: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isDirectory()) walk(full);
      else entries.push(full.slice(pluginPath.length + 1));
    }
  };
  try {
    walk(pluginPath);
  } catch {
    /* unreadable entries hash as their absence */
  }
  entries.sort();
  for (const rel of entries) {
    hash.update(rel);
    hash.update("\0");
    const full = join(pluginPath, rel);
    try {
      if (lstatSync(full).isSymbolicLink()) {
        hash.update("symlink\0");
        hash.update(readlinkSync(full));
      } else {
        hash.update(readFileSync(full));
      }
    } catch {
      hash.update("unreadable");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

/**
 * Canonical content a plugin is trusted AS: sensitive manifest parts
 * (hooks, mcpServers, runtime) plus the on-disk bytes of the runtime module
 * when `pluginPath` is provided and the file exists.
 */
export function pluginContentHash(
  manifest: PluginManifest,
  pluginPath?: string,
): string {
  const sensitive: Record<string, unknown> = {
    hooks: manifest.hooks ?? null,
    mcpServers: manifest.mcpServers ?? null,
    runtime: manifest.runtime ?? null,
  };
  // The trust decision covers the entire plugin tree — not just the runtime
  // entry module — because siblings, hook scripts and shipped executables are
  // all executable content reachable from the approved surfaces. Skipped when
  // no pluginPath is available (manifest-only callers stay comparable).
  if (pluginPath && existsSync(pluginPath)) {
    sensitive.treeSha256 = pluginTreeContentHash(pluginPath);
  }
  return createHash("sha256").update("v2").update(stableStringify(sensitive)).digest("hex");
}

/** Deterministic JSON stringify with sorted object keys (arrays keep order). */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

/**
 * Persisted map of `pluginName → trusted sensitive-content hash`, written at
 * install-consent time and consulted on load. Fail-soft: a missing/corrupt file
 * loads as empty, and a missing entry means "never fingerprinted" (not gated).
 */
export class PluginTrustStore {
  private hashes: Map<string, string> | null = null;

  constructor(private readonly trustFile: string = defaultPluginTrustPath()) {}

  /** Load the trusted hashes. Safe to call repeatedly; re-reads the file. */
  async load(): Promise<void> {
    this.hashes = new Map();
    try {
      const text = await readFile(this.trustFile, "utf-8");
      const data = JSON.parse(text) as { plugins?: Record<string, string> };
      for (const [name, hash] of Object.entries(data.plugins ?? {})) {
        if (typeof hash === "string" && hash.length > 0) this.hashes.set(name, hash);
      }
    } catch {
      /* missing/corrupt → empty (fail-soft) */
    }
  }

  /** The recorded hash for a plugin, or null when none (never fingerprinted). */
  recorded(name: string): string | null {
    return this.hashes?.get(name) ?? null;
  }

  /**
   * Trusted if no recorded hash (legacy) or the recorded hash matches the
   * current content hash; false (needs re-confirmation) if they differ.
   */
  isTrusted(name: string, currentHash: string): boolean {
    const rec = this.hashes?.get(name);
    if (rec === undefined) return true;
    return rec === currentHash;
  }

  /** Record (or update) a plugin's trusted content hash and persist. Called at
   * install-consent and on explicit re-confirmation after a change. */
  async record(name: string, hash: string): Promise<void> {
    if (!this.hashes) await this.load();
    this.hashes!.set(name, hash);
    await this.persist();
  }

  /** Drop a plugin's recorded hash (e.g. on uninstall) and persist. */
  async forget(name: string): Promise<void> {
    if (!this.hashes) await this.load();
    if (this.hashes!.delete(name)) await this.persist();
  }

  private async persist(): Promise<void> {
    const plugins: Record<string, string> = {};
    for (const [name, hash] of this.hashes ?? []) plugins[name] = hash;
    await mkdir(dirname(this.trustFile), { recursive: true });
    await writeFile(this.trustFile, JSON.stringify({ plugins }, null, 2), "utf-8");
  }
}

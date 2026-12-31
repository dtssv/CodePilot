// Plugin content-trust: hash-based re-approval gate. Hashes the sensitive
// manifest parts (hooks/mcp/runtime) plus runtime module file bytes at
// consent; on load, a mismatch skips hooks / MCP / runtime / skills until
// re-confirmed. No recorded hash → not trusted: directory drop is not consent.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HashTrustStore, stableStringify } from "@codepilot/trust/hashTrustStore.js";
import type { PluginManifest, PluginTrustGate } from "./types.js";

/** Default trust-file path: `~/.codepilot/plugins/.trust.json`. */
function defaultPluginTrustPath(): string {
  return join(homedir(), ".codepilot", "plugins", ".trust.json");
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
export function pluginTreeContentHash(pluginPath: string): string {
  const hash = createHash("sha256");
  const entries: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      // Install-origin metadata is written by the host after the tree is
      // approved; it is not plugin content and must not change the hash the
      // user inspected/approved.
      if (dir === pluginPath && name === ".install.json") continue;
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
        hash.update("\0");
        // Follow the link for trust hashing too: mutating the external target
        // must invalidate consent even though the link text is unchanged.
        try {
          hash.update(readFileSync(full));
        } catch {
          hash.update("unreadable-target");
        }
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
export function pluginContentHash(manifest: PluginManifest, pluginPath?: string): string {
  const sensitive: Record<string, unknown> = {
    hooks: manifest.hooks ?? null,
    mcpServers: manifest.mcpServers ?? null,
    runtime: manifest.runtime ?? null,
  };
  // Prompt sections are prompt-injection surface — static text is verbatim
  // model-visible content, dynamicModule selects executable evaluation — so
  // consent must cover the declaration exactly like hooks/mcpServers.
  // Included only when present: an absent key keeps the hash input identical
  // for plugins that never contributed sections, so this coverage does not
  // invalidate their existing consent.
  if (manifest.contributes !== undefined) sensitive.contributes = manifest.contributes;
  // userConfig shapes what the plugin can ask the user for and what its
  // runtime reads back — behavior surface, consent-covered verbatim. Same
  // conditional inclusion as contributes: plugins without it keep their hash.
  if (manifest.userConfig !== undefined) sensitive.userConfig = manifest.userConfig;
  // The trust decision covers the entire plugin tree — not just the runtime
  // entry module — because siblings, hook scripts and shipped executables are
  // all executable content reachable from the approved surfaces. Skipped when
  // no pluginPath is available (manifest-only callers stay comparable).
  if (pluginPath && existsSync(pluginPath)) {
    sensitive.treeSha256 = pluginTreeContentHash(pluginPath);
  }
  return createHash("sha256").update("v2").update(stableStringify(sensitive)).digest("hex");
}

/**
 * Persisted map of `pluginName → trusted sensitive-content hash`, written at
 * install-consent time and consulted on load. Fail-soft in the I/O sense only:
 * a missing/corrupt file loads as empty, and a missing entry means untrusted —
 * a plugin gains execution surfaces by directory drop alone (no config-write
 * act to serve as consent, the way an MCP server's config entry does), so the
 * first appearance must wait for explicit approval. The mechanism — map
 * bookkeeping, fail-soft load, exact-match trust — is the shared
 * {@link HashTrustStore}; this wires the plugins on-disk contract (the
 * `plugins` top-level key) and nothing else.
 */
/** Explicit opt-out for embedders and tests that deliberately run without a
 * trust decision: every plugin reads as trusted, nothing is recorded. Passing
 * this object is a conscious act — distinct from forgetting to wire a gate,
 * which now fails closed. */
export const ALWAYS_TRUSTING_GATE: PluginTrustGate = {
  isTrusted: () => true,
};

export class PluginTrustStore extends HashTrustStore {
  constructor(trustFile: string = defaultPluginTrustPath()) {
    super(trustFile, "plugins");
  }
}

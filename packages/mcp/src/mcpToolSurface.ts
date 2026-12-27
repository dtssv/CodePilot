// MCP tool-surface drift detection. TOFU approval (mcpTrust.ts) gates the
// server CONFIG — command/args/url — but says nothing about the server's
// behavioural surface: the tools it exposes, their schemas, descriptions and
// self-reported annotations. A server binary update or a mid-session
// `notifications/tools/list_changed` can expand that surface with the SAME
// approved config hash, and the re-registration path applied it silently.
//
// This module fingerprints each tool's trust-relevant surface and persists a
// per-project baseline. When a baseline exists and the live surface differs,
// the caller (a) warns the session once per change batch and (b) refuses to
// honour self-reported safety annotations on drifted tools for that
// registration — a server cannot weaken its own scrutiny by drifting.
//
// Trust model: first contact with a server records the baseline SILENTLY —
// there is nothing to compare against, and tightening first-sight trust would
// regress every legitimate server. Drift enforcement applies only when a
// baseline already existed. The baseline updates after each acknowledged
// change (acknowledge-once): the warning fires per actual change, not forever.
// Explicit re-approval UX remains future work; the guarantee closed here is
// that expansion is never SILENT.

import { createHash } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

/** Deterministic JSON stringify with sorted object keys (arrays keep order).
 * Same canonicalisation as mcpTrust so equal surfaces hash equal regardless of
 * server key ordering. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

interface ToolSurfaceInput {
  description?: string | undefined;
  inputSchema: Record<string, unknown>;
  annotations?:
    | {
        readOnlyHint?: boolean | undefined;
        destructiveHint?: boolean | undefined;
      }
    | undefined;
}

/** Fingerprint the trust-relevant surface of one tool: what it claims to do
 * (description), what it accepts (inputSchema) and how it asks to be treated
 * (annotations). Names are the map key, not part of the hash. */
export function mcpToolFingerprint(tool: ToolSurfaceInput): string {
  const surface = {
    description: tool.description ?? "",
    inputSchema: tool.inputSchema ?? null,
    annotations: {
      readOnlyHint: tool.annotations?.readOnlyHint === true,
      // Tri-state preserved: explicit false differs from absent (the MCP
      // default is destructive=true only when the field is missing).
      destructiveHint: tool.annotations?.destructiveHint === undefined ? null : tool.annotations.destructiveHint === true,
    },
  };
  return createHash("sha256").update(stableStringify(surface)).digest("hex");
}

interface ToolSurfaceDiff {
  /** Tools present now but absent from the baseline. */
  added: string[];
  /** Tools in the baseline but gone now. */
  removed: string[];
  /** Tools present in both whose fingerprint changed. */
  changed: string[];
}

/** Diff a server's live tool surface against its recorded baseline. Pure. */
export function diffToolSurface(baseline: Record<string, string>, current: ReadonlyMap<string, string>): ToolSurfaceDiff {
  const added: string[] = [];
  const changed: string[] = [];
  for (const [name, fp] of current) {
    const base = baseline[name];
    if (base === undefined) added.push(name);
    else if (base !== fp) changed.push(name);
  }
  const removed = Object.keys(baseline).filter((n) => !current.has(n));
  added.sort();
  changed.sort();
  removed.sort();
  return { added, removed, changed };
}

/**
 * Persisted per-project baseline of `server → toolName → fingerprint`.
 * In-memory after `load`; `recordServer` mutates and persists through a
 * serialized write queue so concurrent registrations cannot interleave a
 * torn file. I/O failures are non-fatal: worst case is a redundant warning on
 * the next contact (fail-noisy), never a missed expansion (never fail-open).
 *
 * Cross-process races are last-write-wins — accepted: two CLI processes
 * starting against the same project at the same instant may both warn, which
 * is the safe direction.
 */
export class McpToolSurfaceStore {
  private servers: Map<string, Record<string, string>> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    this.servers = new Map();
    try {
      const text = await readFile(this.file, "utf-8");
      const data = JSON.parse(text) as {
        servers?: Record<string, Record<string, string>> | undefined;
      };
      for (const [server, tools] of Object.entries(data.servers ?? {})) {
        if (tools && typeof tools === "object" && !Array.isArray(tools)) {
          const clean: Record<string, string> = {};
          for (const [name, fp] of Object.entries(tools)) {
            if (typeof fp === "string" && fp.length > 0) clean[name] = fp;
          }
          this.servers.set(server, clean);
        }
      }
    } catch {
      /* missing/corrupt → empty baseline (first-contact semantics) */
    }
  }

  /** The recorded baseline for one server, or null when none exists yet. */
  baseline(server: string): Record<string, string> | null {
    const b = this.servers?.get(server);
    return b ? { ...b } : null;
  }

  /** Replace a server's baseline with the live surface and persist. */
  recordServer(server: string, fingerprints: ReadonlyMap<string, string>): Promise<void> {
    if (!this.servers) this.servers = new Map();
    const obj: Record<string, string> = {};
    for (const [name, fp] of fingerprints) obj[name] = fp;
    this.servers.set(server, obj);
    this.writeQueue = this.writeQueue.then(() => this.persist()).catch(() => undefined);
    return this.writeQueue;
  }

  private async persist(): Promise<void> {
    const servers: Record<string, Record<string, string>> = {};
    for (const [server, tools] of this.servers ?? []) servers[server] = tools;
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify({ servers }, null, 2), "utf-8");
  }
}

/** One-line-per-change human summary of a drift batch, for the session
 * steering channel. Names only — never schema/description bodies, which are
 * server-controlled text and must not ride a system notice unsanitized. */
export function formatToolDriftNotice(server: string, diff: ToolSurfaceDiff): string {
  const parts: string[] = [];
  if (diff.added.length > 0) parts.push(`added: ${diff.added.join(", ")}`);
  if (diff.removed.length > 0) parts.push(`removed: ${diff.removed.join(", ")}`);
  if (diff.changed.length > 0) parts.push(`changed: ${diff.changed.join(", ")}`);
  return (
    `MCP server "${server}" tool surface changed since it was first trusted (${parts.join("; ")}). ` +
    "New and changed tools are treated as destructive for this registration — " +
    "their self-reported safety hints are not trusted until the surface is stable. " +
    "Review the server if this update is unexpected."
  );
}

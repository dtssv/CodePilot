// Session factory + repository: createSession, list/search/export, recovery.
// Loads the concrete Session class lazily to avoid a session.ts cycle.

import { existsSync } from "node:fs";
import { mkdir, mkdir as mkdirIo, readFile, stat, writeFile } from "node:fs/promises";
import { registerSessionDeleteArtifactsGc } from "@codepilot/session-store/sessionIo.js";
import { gcProjectArtifacts } from "@codepilot/workspace/artifactGc.js";
import { registerPluginCatalogLoader } from "@codepilot/plugins/marketplace.js";
import { registerMcpCatalogLoader } from "@codepilot/mcp/mcpRegistry.js";
import { wireDetachedChildEntry } from "@codepilot/subagent/detachedSpawn.js";
import { loadCatalogDocument } from "@codepilot/providers/remoteCatalog.js";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event, InterruptedRunInfo } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { SessionOptions, SessionSummary } from "@codepilot/contracts/session.js";
import { loadConfigWithSources, type TelemetryConfig } from "../config/config.js";
import { tryLoadRealTokenizer } from "@codepilot/context/tokens.js";
import type { Session } from "./session.js";
import { runtimeRegistry } from "@codepilot/agentloop/runtime.js";
import { initPluginRuntimes, mergePluginConfig, pluginResourcePaths } from "@codepilot/plugins/plugins.js";
import { allowsCapability } from "@codepilot/plugins/gating.js";
import { createLogger } from "@codepilot/telemetry/logger.js";
import { initTelemetry } from "@codepilot/telemetry/telemetry.js";
import { resolveDefaultModel, resolveModelTarget, applyProviderAndModel } from "@codepilot/providers/providerCatalog.js";
import { getSessionIndex } from "@codepilot/session-store/derivedIndex.js";
import {
  loadSessionState,
  readSessionSearchCorpus,
  type SessionState,
} from "@codepilot/session-store/sessionIo.js";
import { loadCwdFromDisk } from "@codepilot/session-store/cwdSidecar.js";
import { forkParentIdSync } from "@codepilot/session-store/forkChain.js";
import { buildSingleProvider } from "@codepilot/providers/sessionProviders.js";
import {
  SESSIONS_DIR,
  sameCwd,
  scanSessionsDir,
  sessionPath,
  stateSidecarPath,
} from "@codepilot/session-store/paths.js";
import { extractTitleAndMeta } from "@codepilot/context/sessionTitle.js";

export type { RichSessionSummary } from "@codepilot/session-store/derivedIndex.js";
import type { RichSessionSummary } from "@codepilot/session-store/derivedIndex.js";
import { atomicWriteFile } from "@codepilot/paths/atomicWrite.js";

registerSessionDeleteArtifactsGc(async (cwd) => { await gcProjectArtifacts(cwd); });
registerPluginCatalogLoader(<T,>(kind: string, opts?: { force?: boolean }) => loadCatalogDocument<T>(kind as never, opts));
registerMcpCatalogLoader(<T,>(kind: string, opts?: { force?: boolean }) => loadCatalogDocument<T>(kind as never, opts));
{
  // Compiled runtime uses the sibling JS emitter output. Source-plane tests run
  // this file as TypeScript, where the equivalent child entry is the TS source.
  const sibling = fileURLToPath(new URL("./detachedChild.js", import.meta.url));
  if (existsSync(sibling)) {
    wireDetachedChildEntry(sibling);
  } else {
    const source = fileURLToPath(new URL("./detachedChild.ts", import.meta.url));
    wireDetachedChildEntry(source, { source: true });
  }
}

export function countMessages(events: ReadonlyArray<Event>): number {
  let n = 0;
  for (const e of events) {
    if (e.type === "message" && (e.role === "user" || e.role === "assistant")) n++;
  }
  return n;
}

async function writeSessionState(id: string, state: SessionState): Promise<void> {
  // The sidecar lives in the session's own directory — flat legacy or the
  // date-tiered layout for new sessions — so create the family dir itself.
  await mkdirIo(dirname(stateSidecarPath(id)), { recursive: true });
  const clean: SessionState = {};
  if (state.pinned) clean.pinned = true;
  if (state.archived) clean.archived = true;
  // Atomic tmp+rename: a crash or concurrent reader mid-write must never see a
  // truncated state file — loadSessionState fails soft to defaults, so one torn
  // write silently resets pin/archive flags across every client. Multi-client
  // concurrent writers can still lost-update (last-writer-wins), but never corrupt.
  await atomicWriteFile(stateSidecarPath(id), JSON.stringify(clean), "utf-8");
}

/** Archive / unarchive a session. Archiving also clears its pin (a hidden
 * session must not stay the workspace's pinned one). */
export async function setSessionArchived(id: string, archived: boolean): Promise<void> {
  const state = await loadSessionState(id);
  state.archived = archived || undefined;
  if (archived) state.pinned = undefined;
  await writeSessionState(id, state);
}

/** Pin / unpin a session. Pin is **one-per-workspace**: pinning a session
 * clears the pin on every other session sharing its cwd, so each workspace has
 * at most one pinned conversation at a time. */
export async function setSessionPinned(id: string, pinned: boolean): Promise<void> {
  const state = await loadSessionState(id);
  if (!pinned) {
    state.pinned = undefined;
    await writeSessionState(id, state);
    return;
  }
  // Enforce one-per-workspace: find this session's cwd, clear other pins there.
  const myCwd = (await loadCwdFromDisk(id)) ?? "(unknown)";
  const all = await listSessionsFullScan();
  await Promise.all(
    all
      .filter((s) => s.id !== id && s.pinned && sameCwd(s.cwd, myCwd))
      .map((s) => setSessionPinned(s.id, false)),
  );
  state.pinned = true;
  state.archived = undefined; // pinning un-archives
  await writeSessionState(id, state);
}

export function generateSessionId(): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  return `${ts}_${randomUUID().slice(0, 8)}`;
}

/**
 * Resolve a "sticky" model from session history: (1) resumed session's last
 * model, (2) newest session in the SAME cwd, (3) newest in ANY cwd. Returns
 * undefined (→ config default) when none. Best-effort — never throws.
 */
async function resolveSessionModel(
  cwd: string,
  sessionId?: string,
): Promise<string | undefined> {
  try {
    // Resume fast path: prefer the SQLite session index (no JSONL parse), then
    // this session's file directly — avoid `listSessions()` which parses every
    // session's JSONL on a cold index (the biggest first-resume stall).
    if (sessionId) {
      try {
        const idx = getSessionIndex();
        // Point lookup against the last indexed snapshot: `list()` stats every
        // session file and was the remaining cold-resume stall after the index
        // handle itself became process-cached.
        const hit = idx?.get(sessionId);
        if (hit?.model) return hit.model;
      } catch {
        /* index unavailable — fall through */
      }
      const self = await extractTitleAndMeta(sessionPath(sessionId), sessionId).catch(
        () => undefined,
      );
      if (self?.model) return self.model;
    }
    // Index-first: the newest-model lookup reads the last indexed snapshot
    // without reconciling — model stickiness tolerates bounded staleness, and
    // a full scan stats every session file (the slowest single operation in
    // fresh-session creation on hosts with expensive file I/O). Every step is
    // individually guarded: an index that cannot open, read, or yield a row
    // degrades to the authoritative scan rather than to no model at all.
    try {
      const idx = getSessionIndex();
      const hit = idx?.newestModelRows(cwd)[0];
      if (hit) return hit.model;
    } catch {
      /* fall through to the scan */
    }
    const all = await listSessions(); // newest-first, every workspace
    const sameCwdHit = all.find((s) => sameCwd(s.cwd, cwd) && s.model);
    if (sameCwdHit?.model) return sameCwdHit.model;
    const anyHit = all.find((s) => s.model);
    return anyHit?.model;
  } catch {
    return undefined;
  }
}


/** Phase timing for cold-start profiling: enabled with
 * CODEPILOT_SESSION_TIMING=1, writes one stderr line per createSession with
 * per-phase milliseconds. The phases are coarse on purpose — this is a
 * continuous-production probe, not a benchmark harness. */
function sessionPhaseTimer(): (phase: string) => void {
  const enabled = process.env.CODEPILOT_SESSION_TIMING === "1";
  const t0 = performance.now();
  let last = t0;
  const marks: string[] = [];
  return (phase: string) => {
    if (!enabled) return;
    const now = performance.now();
    marks.push(`${phase}=${(now - last).toFixed(0)}`);
    last = now;
    if (phase === "done") {
      process.stderr.write(`[session-timing] total=${(now - t0).toFixed(0)}ms ${marks.join(" ")}
`);
    }
  };
}

export async function createSession(opts: SessionOptions): Promise<Session> {
  const mark = sessionPhaseTimer();
  await mkdir(SESSIONS_DIR, { recursive: true });
  mark("mkdir");
  // Layered load: the merged config drives behaviour, but the per-layer
  // decomposition is kept for permission rule-scope attribution — once the
  // merge flattens user/repo/managed permission arrays, which layer a rule
  // came from is unrecoverable, and the approval card's "scope of impact"
  // answer depends on it.
  // NOTE: caller config stays OUT of the loader and merges after validation:
  // embedder-supplied config is not subject to file-schema validation, and
  // passing it as the loader's `explicit` layer would silently subject it to
  // file-schema rules it never opted into.
  const layered = await loadConfigWithSources(opts.cwd);
  mark("config");
  const config = { ...layered.config, ...(opts.config ?? {}) };
  // Attribution extraction: file-backed layers only. Plugin-contributed or
  // caller-inline rules carry no layer identity and stay honestly
  // unattributed (provenance without a scope) rather than guessed.
  const SCOPE_BY_LAYER = { managed: "policy", user: "user", repo: "project" } as const;
  const permissionRuleScopes = layered.sources
    .filter((l) => l.name in SCOPE_BY_LAYER)
    .reverse() // sources are lowest-priority first; attribution scans highest first
    .map((l) => ({
      scope: SCOPE_BY_LAYER[l.name as keyof typeof SCOPE_BY_LAYER],
      rules: {
        allow: [...(((l.value as { permissions?: { allow?: string[] } }).permissions?.allow) ?? [])],
        ask: [...(((l.value as { permissions?: { ask?: string[] } }).permissions?.ask) ?? [])],
        deny: [...(((l.value as { permissions?: { deny?: string[] } }).permissions?.deny) ?? [])],
      },
    }))
    .filter((l) => l.rules.allow.length + l.rules.ask.length + l.rules.deny.length > 0);
  // Env OTEL vars win over config.telemetry; no endpoint anywhere = no-op.
  initTelemetry((config as { telemetry?: TelemetryConfig }).telemetry);
  const id = opts.sessionId ?? generateSessionId();
 // BPE token counting (o200k_base) unless `preciseTokens: false`. Process-wide
 // and best-effort: a load failure leaves the heuristic active. Safe to call
 // repeatedly.
  if (config.preciseTokens !== false) {
    await tryLoadRealTokenizer().catch(() => false);
  }
  mark("tokenizer");
 // Model priority: explicit opts.model > a model remembered from session
 // history (this session on resume → newest session in the same cwd →
 // newest session anywhere) > config default. This keeps the model "sticky"
 // instead of always snapping back to the first configured one.
  const model = opts.model ?? (await resolveSessionModel(opts.cwd, opts.sessionId)) ?? config.model;
  mark("model-resolve");

 // Plugin-provided agent runtimes. Registering
 // before the Session is constructed is what makes `runtime: "<plugin>"` in
 // config resolvable — `Session.getRuntime` throws on unknown names.
  let runtime = opts.runtime ?? config.runtime;
  let pluginSkillDirs: string[] | undefined = opts.pluginSkillDirs;
  let pluginAgentDirs: string[] | undefined = opts.pluginAgentDirs;
  let pluginConfig = config;
  let pluginRuntimeOwners: Record<string, string> | undefined;
  let pluginUiAllowed: Record<string, boolean> | undefined;
  // Extension-point audit rows collected through the plugin pipeline and
  // flushed into the session log once it exists — construction-time admission
  // decisions are session genesis and belong at the head of its transcript.
  const extensionAuditRows: Extract<import("@codepilot/contracts/events.js").Event, { type: "extension_audit" }>[] = [];
  if (opts.pluginRuntimes !== false) {
    const log = createLogger("plugins");
    try {
      let trust = opts.pluginTrust;
      if (!trust) {
        const { PluginTrustStore } = await import("@codepilot/plugins/plugins-trust.js");
        const store = new PluginTrustStore();
        await store.load().catch(() => {});
        trust = store;
      }
      // Default strict: undeclared capabilities are denied unless the user
        // consciously opts back into legacy passthrough.
        const strictPermissions = config.pluginStrictPermissions !== false;
      const init = await initPluginRuntimes(opts.cwd, {
        existingRuntime: runtime,
        registry: runtimeRegistry,
        trust,
        strictPermissions,
        onPluginRejected: (r) => {
          extensionAuditRows.push({
            type: "extension_audit",
            extension: "plugin",
            kind: "schema_validation",
            subject: r.plugin,
            outcome: "rejected",
            detail: r.reason.slice(0, 300),
          });
        },
      });
      runtime = runtime ?? init.defaultRuntime;
      // Plugin-UI capability snapshot: the mediation gate reads this record
      // live, and discovery already evaluated every manifest under the same
      // strict-permissions posture — undeclared or unknown plugins deny.
      pluginUiAllowed = Object.fromEntries(
        [...init.plugins].map(([name, p]) => [
          name,
          allowsCapability(p.manifest, "ui", strictPermissions),
        ]),
      );
      pluginRuntimeOwners = Object.fromEntries(
        [...init.registered].map(([pluginName, runtimeName]) => [runtimeName, pluginName]),
      );
      for (const [plugin, message] of init.errors) {
        log.warn(`plugin ${plugin}: runtime module failed to load — ${message}`);
        extensionAuditRows.push({
          type: "extension_audit",
          extension: "plugin",
          kind: "failure_containment",
          subject: plugin,
          outcome: "contained",
          detail: `runtime module failed to load — ${message}`.slice(0, 300),
        });
      }
      // Admission evidence: every discovered plugin that survived loading is
      // part of this session's capability surface — the positive half of the
      // audit question, without which absences are ambiguous.
      for (const [name] of init.plugins) {
        if (init.errors.has(name)) continue;
        extensionAuditRows.push({
          type: "extension_audit",
          extension: "plugin",
          kind: "registration",
          subject: name,
          outcome: "ok",
        });
      }
      // Wire a plugin's remaining contributions (hooks + MCP via config merge,
      // skills + agents via discovery dirs). Each step is fault-isolated — a
      // single misconfigured plugin is skipped and never aborts session creation.
      try {
        const merged = mergePluginConfig(
          config as Record<string, unknown>,
          init.plugins,
          (m) => log.warn(m),
          trust,
          strictPermissions,
        ) as typeof config;
        // Keep the authoritative runtime resolved above; take only the
        // hooks/mcpServers the merge contributed (a broken module must not
        // become the default runtime).
        pluginConfig = { ...merged, runtime };
      } catch (err) {
        log.warn(`plugin config merge failed — ${(err as Error).message}`);
        extensionAuditRows.push({
          type: "extension_audit",
          extension: "plugin",
          kind: "failure_containment",
          subject: "config-merge",
          outcome: "contained",
          detail: `config merge failed — ${(err as Error).message}`.slice(0, 300),
        });
      }
      try {
        const paths = pluginResourcePaths(init.plugins, (m) => log.warn(m), trust);
        if (paths.skills.length > 0) {
          pluginSkillDirs = [...(pluginSkillDirs ?? []), ...paths.skills];
        }
        if (paths.agents.length > 0) {
          pluginAgentDirs = [...(pluginAgentDirs ?? []), ...paths.agents];
        }
      } catch (err) {
        log.warn(`plugin resource paths failed — ${(err as Error).message}`);
      }
    } catch (err) {
 // Conflicting plugin defaults and the like: a misconfigured plugin must
 // not make the session unusable, so fall back to the default loop.
      log.warn(`plugin runtime init failed — ${(err as Error).message}`);
    }
  }

 // Expand the chosen model into a fully-resolved config: a model name alone is
 // not enough — the provider/apiKey/baseURL live in the matching `providers`
 // preset. Without this, buildSingleProvider falls back to Anthropic and fails.
  let resolvedConfig = pluginConfig;
  let resolvedModel = model ?? "";
  const target = model ?? resolveDefaultModel(pluginConfig)?.model;
  if (target) {
    const { providerId } = resolveModelTarget(pluginConfig, target);
    const applied = applyProviderAndModel(pluginConfig, providerId, target);
    resolvedConfig = applied.config;
    resolvedModel = applied.model;
  }
  // Lazy value import of the Session class. Keeping it out of the module's
  // static imports is what breaks the session.ts ⇄ session-utils.ts runtime
  // cycle: this module stays a leaf that session.ts can import freely, and the
  // concrete class is only resolved when a session is actually constructed.
  mark("provider-resolve");
  const { Session } = await import("./session.js");
  mark("session-import");
  const session = new Session(id, {
    ...opts,
    config: resolvedConfig,
    runtime,
    pluginSkillDirs,
    pluginAgentDirs,
    pluginRuntimeOwners,
    pluginUiAllowed,
 // Empty string forces Session to keep config.model; avoid inventing a
  // vendor id the user never configured.
    model: resolvedModel || config.model || "",
    permissionRuleScopes,
  });
  mark("session-construct");
  await session.lifecycle.init();
  mark("lifecycle-init");
  // Genesis audit rows join the transcript the same way every session event
  // does: in-memory list, durable JSONL, live notify — persistEvent alone
  // only writes the log (see append.ts: the in-memory transcript is the
  // caller's responsibility).
  {
    const host = session as unknown as {
      events: import("@codepilot/contracts/events.js").Event[];
      notify(e: import("@codepilot/contracts/events.js").Event): void;
    };
    for (const row of extensionAuditRows) {
      host.events.push(row);
      await session.persistEvent(row);
      host.notify(row);
    }
  }
  mark("done");
  return session;
}

// SQLite metadata index. Opened lazily and cached per process. The
// daemon and standalone CLI each hold their own handle to the shared index.db;
// cross-process safety comes from WAL + busy_timeout inside sessionIndex.ts.
/**
 * List session summaries (title, model, mode, message count, mtime).
 * Filter by cwd or search via `searchSessions`.
 */
export async function listSessions(
  cwd?: string
): Promise<RichSessionSummary[]> {
  await mkdir(SESSIONS_DIR, { recursive: true });
  // Fast path: SQLite metadata index (reconciles only changed sessions).
  const index = getSessionIndex();
  if (index) {
    try {
      return index.list(cwd);
    } catch {
      // Any index error → fall through to the authoritative full scan.
    }
  }
  return listSessionsFullScan(cwd);
}

async function listSessionsFullScan(
  cwd?: string
): Promise<RichSessionSummary[]> {
  await mkdir(SESSIONS_DIR, { recursive: true });
  // Enumerate live (`.jsonl`) and cold (`.jsonl.br`) sessions alike, across
  // both the flat legacy layout and the date-tiered one. A cold session's
  // mtime (on the `.jsonl.br`) is its updatedAt; its content is read
  // transparently by `extractTitleAndMeta`.
  const entries = await scanSessionsDir(SESSIONS_DIR);
  const summaries: RichSessionSummary[] = [];
  for (const entry of entries) {
    const id = entry.id;
    try {
      const st = await stat(entry.path);
      const derived = await extractTitleAndMeta(sessionPath(id), id);
      const state = await loadSessionState(id);
      summaries.push({
        id,
        title: derived.title,
        updatedAt: st.mtimeMs,
 // Never invent cwd from the filter arg — that made every session
 // appear bound to whichever workspace you asked about.
        cwd: derived.cwd ?? "(unknown)",
        mode: derived.mode,
        model: derived.model,
        messageCount: derived.messageCount,
        pinned: state.pinned,
        archived: state.archived,
        forkedFromId: forkParentIdSync(SESSIONS_DIR, id),
      });
    } catch {
 /* skip */
    }
  }
  // Filter by cwd when given (strict — unknown cwd sessions are excluded).
  let filtered = cwd
    ? summaries.filter((s) => sameCwd(s.cwd, cwd))
    : summaries;
  // Drafts: session/new creates a live session before any prompt. Keep it
  // out of the sidebar until the user actually sends a message.
  filtered = filtered.filter((s) => s.messageCount > 0);
  filtered.sort((a, b) => b.updatedAt - a.updatedAt);
  return filtered;
}

/** A crash-suspended session found by {@link recoverSuspendedSessions}: its id,
 * cwd, and the recovery outcome from sealing it. */
interface RecoveredSession {
  id: string;
  cwd: string;
  recovery: InterruptedRunInfo;
}

/** Outcome of a boot-time reconcile sweep. Carries the sealed sessions plus
 * telemetry counters so a host can log how many in-flight sessions were found
 * vs. actually sealed. */
export interface ReconcileSummary {
  /** Sessions that were sealed to idle (their load appended a recovery seal). */
  recovered: RecoveredSession[];
  /** Candidates whose last status was in-flight when the sweep started. */
  scanned: number;
  /** Candidates actually sealed this sweep. Equals `recovered.length`. */
  sealed: number;
  /** Candidates skipped — already clean when loaded, or isolated by a
   * per-session error (a live writer's lease, an unreadable file). */
  skipped: number;
}

/** Scan the sessions directory for sessions whose last status is in-flight
 * (running / waiting_permission) — the de-facto crash-suspended marker — when
 * the SQLite index is unavailable. Reads each JSONL fully but only extracts the
 * last status + cwd; bounded by the number of sessions on disk. */
async function suspendedSessionsFullScan(): Promise<
  Array<{ id: string; cwd: string }>
> {
  // Only live transcripts can carry an in-flight tail — a cold file was frozen
  // at rest. Scans both layouts like the listing sweep.
  const entries = (await scanSessionsDir(SESSIONS_DIR)).filter((e) => !e.cold);
  const out: Array<{ id: string; cwd: string }> = [];
  for (const entry of entries) {
    const id = entry.id;
    try {
      const text = await readFile(entry.path, "utf-8");
      let lastStatus: string | null = null;
      let cwd = "(unknown)";
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line) as Event;
          if (e.type === "status") lastStatus = e.status;
          if (e.cwd) cwd = e.cwd;
        } catch {
          /* skip malformed line */
        }
      }
      if (lastStatus === "running" || lastStatus === "waiting_permission") {
        out.push({ id, cwd });
      }
    } catch {
      /* unreadable → skip */
    }
  }
  return out;
}

/**
 * Boot-time crash-recovery sweep: finds sessions with an in-flight JSONL tail
 * and seals each to a clean idle. Seal-only by default — never auto-resumes
 * (double-execution risk). Uses the SQLite fast path with a full-scan fallback.
 *
 * `onSealed` fires for each session the load actually sealed, before disposal.
 * Returning "keep" transfers ownership to the callback — the sweep skips
 * disposal and the caller becomes responsible for the session's lifecycle
 * (the boot auto-resume path registers it process-wide and re-enters the
 * loop; anything else must dispose it). Sessions the callback does not claim
 * are disposed exactly as before.
 */
export async function recoverSuspendedSessions(opts?: {
  /** Config applied to each recovered session's load (model resolution, etc.).
   * The recovery itself does not run the agent, so most config is irrelevant. */
  config?: CodepilotConfig;
  /** Ownership transfer point for sealed sessions; see the docblock above. */
  onSealed?: (entry: {
    session: import("./session.js").Session;
    id: string;
    cwd: string;
    recovery: import("@codepilot/contracts/events.js").InterruptedRunInfo;
  }) => Promise<"keep" | void> | "keep" | void;
  /** Chat provider override threaded into each recovery load — a test seam
   * (the resumed turn otherwise samples the configured real provider). */
  provider?: import("@codepilot/contracts/chatProvider.js").ChatProvider;
}): Promise<ReconcileSummary> {
  await mkdir(SESSIONS_DIR, { recursive: true });
  let candidates: Array<{ id: string; cwd: string }>;
  const index = getSessionIndex();
  if (index) {
    try {
      candidates = index.suspended().map((s) => ({ id: s.id, cwd: s.cwd }));
    } catch {
      candidates = await suspendedSessionsFullScan();
    }
  } else {
    candidates = await suspendedSessionsFullScan();
  }

  const recovered: RecoveredSession[] = [];
  let skipped = 0;
  for (const c of candidates) {
    try {
      const session = await createSession({
        cwd: c.cwd && c.cwd !== "(unknown)" ? c.cwd : process.cwd(),
        sessionId: c.id,
        // Suppress the interactive auto-continue-on-load inside the sweep:
        // session init fires it for ANY load, which would bypass the
        // unattended-resume gate entirely (mode posture, crash-loop guard)
        // whenever a user pair-enabled it. Unattended re-entry has exactly
        // one decision point — the orchestration's onSealed — and interactive
        // loads keep the mechanism untouched.
        config: { ...opts?.config, resumeInterruptedTurns: false },
        ...(opts?.provider ? { provider: opts.provider } : {}),
      });
      let keep = false;
      try {
        const recovery = session.lifecycle.getInterruptedRecovery();
        // The index/scan can lag the on-disk truth (a session may have been
        // cleanly idled since). Only report sessions the load actually sealed.
        if (recovery) {
          recovered.push({ id: c.id, cwd: c.cwd, recovery });
          if (opts?.onSealed) {
            // A throwing callback must not strand the session undisposed nor
            // abort the sweep: treat it as a non-claim and dispose as usual.
            try {
              keep = (await opts.onSealed({ session, id: c.id, cwd: c.cwd, recovery })) === "keep";
            } catch {
              keep = false;
            }
          }
        } else {
          skipped += 1; // already clean when loaded
        }
      } finally {
        if (!keep) await session.lifecycle.dispose();
      }
    } catch {
      // Isolate per-session failure — keep sweeping the rest. A live writer's
      // lease (another process owns recovery) or an unreadable file lands here.
      skipped += 1;
    }
  }
  return {
    recovered,
    scanned: candidates.length,
    sealed: recovered.length,
    skipped,
  };
}

/**
 * Search session summaries by title or content (case-insensitive). Returns
 * matches sorted by recency.
 */
export async function searchSessions(
  query: string,
  opts: { cwd?: string; limit?: number } = {}
): Promise<RichSessionSummary[]> {
  // Fast path: metadata-only search via the index (title / cwd / first user
  // message). Does not scan full message bodies — a deliberate scope choice
  // When the index is off, the full-corpus fallback below runs.
  const index = getSessionIndex();
  if (index) {
    try {
      return index.search(query, opts);
    } catch {
      /* fall through to full-scan search */
    }
  }
  const all = await listSessionsFullScan(opts.cwd);
  if (!query.trim()) return all;
  const q = query.toLowerCase();
  const matches: Array<{ s: RichSessionSummary; score: number }> = [];
  for (const s of all) {
    if (s.title.toLowerCase().includes(q)) {
      matches.push({ s, score: 100 });
      continue;
    }
 // Look at the persisted content for richer matching.
    const content = await readSessionSearchCorpus(s.id);
    if (content.toLowerCase().includes(q)) {
      matches.push({ s, score: 1 });
    }
  }
  matches.sort((a, b) => b.score - a.score || b.s.updatedAt - a.s.updatedAt);
  const out = matches.map((m) => m.s);
  return opts.limit ? out.slice(0, opts.limit) : out;
}
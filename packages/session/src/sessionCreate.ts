import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { SessionOptions } from "@codepilot/contracts/session.js";
import { loadConfigWithSources, type TelemetryConfig } from "@codepilot/config/config.js";
import { permissionRuleScopes, withCallerConfig } from "@codepilot/config/sessionConfig.js";
import { emitIgnoredProjectSettings } from "@codepilot/trust/sessionBind.js";
import { tryLoadRealTokenizer } from "@codepilot/context/tokens.js";
import type { Session } from "./session.js";
import { runtimeRegistry } from "@codepilot/agentloop/runtime.js";
import { initPluginRuntimes, mergePluginConfig, pluginResourcePaths } from "@codepilot/plugins/plugins.js";
import { allowsCapability } from "@codepilot/plugins/gating.js";
import { createLogger } from "@codepilot/telemetry/logger.js";
import { initTelemetry } from "@codepilot/telemetry/telemetry.js";
import { resolveDefaultModel, resolveModelTarget, applyProviderAndModel } from "@codepilot/providers/providerCatalog.js";
import { getSessionIndex } from "@codepilot/session-store/derivedIndex.js";
import { SESSIONS_DIR, sameCwd, sessionPath } from "@codepilot/session-store/paths.js";
import { extractTitleAndMeta } from "@codepilot/context/sessionTitle.js";
import { listSessions } from "./sessionCatalog.js";

export function generateSessionId(): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  return `${ts}_${randomUUID().slice(0, 8)}`;
}

/**
 * Resolve a "sticky" model from session history: (1) resumed session's last
 * model, (2) newest session in the SAME cwd, (3) newest in ANY cwd. Returns
 * undefined (→ config default) when none. Best-effort — never throws.
 */
async function resolveSessionModel(cwd: string, sessionId?: string): Promise<string | undefined> {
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
      const self = await extractTitleAndMeta(sessionPath(sessionId), sessionId).catch(() => undefined);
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
  // The caller's config stays out of the loader: it is not a file, so the file
  // schema does not apply to it.
  const layered = await loadConfigWithSources(opts.cwd);
  mark("config");
  const config = withCallerConfig(layered.config, opts.config);
  // Env OTEL vars win over config.telemetry; no endpoint anywhere = no-op.
  initTelemetry((config as { telemetry?: TelemetryConfig | undefined }).telemetry);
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

  const pluginState = await initSessionPluginState(opts, config);
  const { runtime, pluginSkillDirs, pluginAgentDirs, pluginConfig, pluginRuntimeOwners, pluginUiAllowed, extensionAuditRows } = pluginState;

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
    permissionRuleScopes: permissionRuleScopes(layered.sources),
    fileConfig: layered.config,
  });
  mark("session-construct");
  emitIgnoredProjectSettings(session, layered.ignoredProjectSettings);
  await session.lifecycle.init();
  mark("lifecycle-init");
  // Genesis audit rows join the transcript the same way every session event
  // does: in-memory list, durable JSONL, live notify — persistEvent alone
  // only writes the log (see append.ts: the in-memory transcript is the
  // caller's responsibility).
  {
    const host = session as unknown as {
      appendEvent(e: import("@codepilot/contracts/events.js").Event): void;
      notify(e: import("@codepilot/contracts/events.js").Event): void;
    };
    for (const row of extensionAuditRows) {
      host.appendEvent(row);
      await session.persistEvent(row);
      host.notify(row);
    }
  }
  mark("done");
  return session;
}

async function initSessionPluginState(
  opts: SessionOptions,
  config: Awaited<ReturnType<typeof loadConfigWithSources>>["config"],
): Promise<{
  runtime: string | undefined;
  pluginSkillDirs: string[] | undefined;
  pluginAgentDirs: string[] | undefined;
  pluginConfig: Awaited<ReturnType<typeof loadConfigWithSources>>["config"];
  pluginRuntimeOwners: Record<string, string> | undefined;
  pluginUiAllowed: Record<string, boolean> | undefined;
  extensionAuditRows: Array<Extract<import("@codepilot/contracts/events.js").Event, { type: "extension_audit" }>>;
}> {
  // Plugin-provided agent runtimes. Registering before the Session is
  // constructed is what makes `runtime: "<plugin>"` in config resolvable —
  // Session.getRuntime throws on unknown names.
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
        const { PluginTrustStore } = await import("@codepilot/plugins/pluginsTrust.js");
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
      pluginUiAllowed = Object.fromEntries([...init.plugins].map(([name, p]) => [name, allowsCapability(p.manifest, "ui", strictPermissions)]));
      pluginRuntimeOwners = Object.fromEntries([...init.registered].map(([pluginName, runtimeName]) => [runtimeName, pluginName]));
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
        const merged = mergePluginConfig(config as Record<string, unknown>, init.plugins, (m) => log.warn(m), trust, strictPermissions) as typeof config;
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
  return {
    runtime,
    pluginSkillDirs,
    pluginAgentDirs,
    pluginConfig,
    pluginRuntimeOwners,
    pluginUiAllowed,
    extensionAuditRows,
  };
}

// Session MCP support: startMcp boots configured MCP servers and registers
// their tools; resolveSessionMcpReferences expands `@mcp:<server>/<uri>` into
// inline resource content; jsonSchemaToZod/compileJsonSchema convert the
// JSON-Schema subset MCP servers use into Zod.

import { z } from "zod";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  McpManager,
  resolveMcpReferences,
  normalizeMcpToolName,
} from "./mcp.js";
import { acquireSharedMcp } from "./mcp-pool.js";
import {
  defaultMcpTrustPath,
  McpTrustStore,
  mcpServerConfigHash,
  listProjectMcpServers,
  approveProjectMcpServer,
  type ProjectMcpServer,
} from "@codepilot/mcp/mcpTrust.js";
import { loadConfigWithSources } from "../config/config.js";
import { projectStatePath } from "@codepilot/paths/projectState.js";
import type { McpServerRequestHandler } from "@codepilot/mcp/mcp-types.js";
import type { ToolRegistry } from "@codepilot/toolkernel/types.js";
import { spillHeadTail } from "@codepilot/toolkernel/spill.js";
import {
  sanitizeMcpSchemaDescriptions,
  sanitizeUntrustedMcpText,
} from "@codepilot/mcp/mcpResultSanitize.js";
import {
  diffToolSurface,
  formatToolDriftNotice,
  McpToolSurfaceStore,
  mcpToolFingerprint,
} from "@codepilot/mcp/mcpToolSurface.js";
import { mcpReachability, resolveMcpToolExposure } from "@codepilot/mcp/mcpExposure.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { SessionOptions } from "@codepilot/contracts/session.js";

/** Server names defined in PROJECT-scoped files (`<cwd>/.codepilot/config.json`
 * and `<cwd>/.mcp.json`). These can arrive with someone else's code, so they
 * are the ones gated by trust-on-first-use. User-level / managed servers are
 * the user's own and are never gated here. Best-effort and fail-closed for the
 * gate: a name that cannot be read simply isn't matched, and a project server
 * only ever starts after an explicit approval, so a parse miss never opens the
 * gate. */
function projectSourcedMcpServerNames(cwd: string): Set<string> {
  const names = new Set<string>();
  const addFrom = (path: string, pick: (parsed: Record<string, unknown>) => unknown) => {
    if (!existsSync(path)) return;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
      const servers = pick(parsed);
      if (servers && typeof servers === "object") {
        for (const name of Object.keys(servers as Record<string, unknown>)) names.add(name);
      }
    } catch {
      /* malformed project file → contributes no names (gate stays closed) */
    }
  };
  // Repo config: mcpServers lives under the top-level key.
  addFrom(join(cwd, ".codepilot", "config.json"), (p) => p.mcpServers);
  // Project .mcp.json: a bare { mcpServers: {...} } at the repo root.
  addFrom(join(cwd, ".mcp.json"), (p) => p.mcpServers);
  return names;
}

/** Per-project trust-file path for the MCP TOFU gate. Matches what the Session
 * passes to `startMcp`, so an approval made via the RPC surface is the same
 * record the gate later checks. */
function mcpTrustFileForCwd(cwd: string): string {
  return projectStatePath(cwd, "mcp-trust.json");
}

/** List project-sourced MCP servers for a workspace with their approval status.
 * Loads the effective (merged/interpolated) config so the hash matches what the
 * gate checks at session start. */
export async function listProjectMcpServersForCwd(cwd: string): Promise<ProjectMcpServer[]> {
  const projectNames = projectSourcedMcpServerNames(cwd);
  if (projectNames.size === 0) return [];
  const { config } = await loadConfigWithSources(cwd);
  const effective = (config.mcpServers ?? {}) as Record<string, Record<string, unknown>>;
  return listProjectMcpServers(projectNames, effective, mcpTrustFileForCwd(cwd));
}

/** Approve a project-sourced MCP server for a workspace at its current effective
 * config. Throws if the name is not project-sourced. */
export async function approveProjectMcpServerForCwd(cwd: string, name: string): Promise<void> {
  const projectNames = projectSourcedMcpServerNames(cwd);
  const { config } = await loadConfigWithSources(cwd);
  const effective = (config.mcpServers ?? {}) as Record<string, Record<string, unknown>>;
  await approveProjectMcpServer(name, projectNames, effective, mcpTrustFileForCwd(cwd));
}

/** Minimal structural view of the Session fields startMcp needs. Uses a
 * callback for the (private) tool registry to avoid a public type cycle. */
export interface SessionMcpHost {
  readonly config: CodepilotConfig;
  readonly cwd: string;
  readonly onMcpOpenAuthUrl?: SessionOptions["onMcpOpenAuthUrl"];
  readonly onMcpServerRequest?: SessionOptions["onMcpServerRequest"];
 /** Called with the session's (private) tool registry. */
  withToolRegistry<T>(fn: (registry: ToolRegistry) => T): T;
 /** Stash the unregister fn for the reverse-request handler so the session
  * can detach it on dispose. Critical for the SHARED (pooled) manager: without
  * unregistering, a disposed session's handler stays registered and a server
  * reverse request would be routed to a dead session. */
  setMcpRequestHandlerCleanup?(unregister: () => void): void;
 /** Stash the session's own reverse-request handler so the session can tag its
  * own direct `mgr.invoke` calls (e.g. the `mcp` meta-tool path) with it for
  * per-call reverse-request affinity. Null when the session has no handler. */
  setMcpRequestHandler?(handler: McpServerRequestHandler | null): void;
 /** Stash the unregister fn for the tools-changed handler (see
  * setMcpRequestHandlerCleanup — a separate slot so both cleanups survive). */
  setMcpToolsChangedCleanup?(unregister: () => void): void;
 /** Called when an allowlisted MCP server notification should be delivered into
  * the session (the opt-in inbound channel). The host synthesizes a user-role
  * message describing the notification. Only invoked when
  * `config.inboundChannels.enabled` and the notification matches the allowlist.
  */
  onMcpInboundNotification?(server: string, method: string, params: unknown): void;
 /** Stash the unregister fn for the inbound-notification handler so the session
  * can detach it on dispose (same rationale as the reverse-request cleanup). */
  setMcpNotificationCleanup?(unregister: () => void): void;
 /** Called when a server's tool surface drifted from its recorded baseline
  * (tools added/removed/changed). `notice` is a user-visible, secret-free
  * summary. The host should surface it in-session — expansion of a trusted
  * server's capabilities must never be silent. */
  onMcpToolDrift?(server: string, notice: string): void;
 /** Override for the project-sourced MCP trust-file path. `Session` passes
  * `mcpTrustFileForCwd(cwd)` (`projectStatePath(cwd, "mcp-trust.json")`);
  * omitting it falls back to `~/.codepilot/mcp-trust.json` (standalone/test use). */
  readonly mcpTrustFile?: string;
}

/** Whether an inbound MCP notification matches the allowlist. An entry matches
 * by exact `server:method`, bare `method`, or bare `server`. An empty allowlist
 * matches nothing (fail-safe: delivery requires an explicit allowlist). */
export function inboundNotificationAllowed(
  allow: string[],
  server: string,
  method: string,
): boolean {
  if (allow.length === 0) return false;
  const full = `${server}:${method}`;
  for (const entry of allow) {
    if (entry === full || entry === method || entry === server) return true;
  }
  return false;
}

/** Render an inbound MCP notification as a short user-visible message for the
 * session's steering queue. Params are JSON-encoded and truncated so an
 * oversized payload can't blow up a turn's context. */
export function formatInboundNotification(
  server: string,
  method: string,
  params: unknown,
): string {
  let detail = "";
  try {
    if (params !== undefined && params !== null) {
      const json = JSON.stringify(params);
      if (json && json !== "{}" && json !== "null") {
        detail = `\n${json.length > 1000 ? json.slice(0, 1000) + "…" : json}`;
      }
    }
  } catch {
    /* non-serializable params → omit detail */
  }
  return `Inbound notification from MCP server "${server}" (${method}).${detail}`;
}

/** Start configured MCP servers (shared process-wide) and register tools.
 * Errors are non-fatal so a broken server can't block the session. */
export async function startMcp(host: SessionMcpHost): Promise<McpManager | null> {
  if (!host.config.mcpServers) return null;
  // Allowlist: when non-empty, only listed server names may start. A configured
  // server not on the list is refused (and noted), regardless of its own config.
  const allowed = host.config.mcpAllowedServers;
  const hasAllowlist = Array.isArray(allowed) && allowed.length > 0;
  const allowSet = hasAllowlist ? new Set(allowed) : null;
  // Trust-on-first-use gate for PROJECT-sourced servers: a server shipped in a
  // project file can run an arbitrary command, so it must be approved before it
  // is launched. User-level / managed servers are the user's own and skip this.
  const projectNames = projectSourcedMcpServerNames(host.cwd);
  const trust = new McpTrustStore(host.mcpTrustFile);
  if (projectNames.size > 0) await trust.load();
  const active = Object.fromEntries(
    Object.entries(host.config.mcpServers)
      .filter(([name, cfg]) => {
        if (cfg?.disabled) return false;
        if (allowSet && !allowSet.has(name)) {
          process.stderr.write(
            `[session] MCP server "${name}" is not in mcpAllowedServers — refusing to start\n`,
          );
          return false;
        }
        if (projectNames.has(name)) {
          const hash = mcpServerConfigHash(cfg);
          if (!trust.isTrusted(name, hash)) {
            process.stderr.write(
              `[session] MCP server "${name}" is defined in a project file and has not been ` +
                `approved — refusing to start. It can run an arbitrary command from this ` +
                `repository. Review it, then approve it to launch it (the approval is ` +
                `remembered per-project and re-checked if its command changes).\n`,
            );
            return false;
          }
        }
        return true;
      })
      .map(([name, cfg]) => {
        // Project-sourced servers must never inherit the full parent env (even
        // if the repo's config sets `inheritEnv: true`): keep them on the
        // baseline + explicit envPassthrough/env allowlist.
        if (projectNames.has(name) && cfg && typeof cfg === "object" && cfg.inheritEnv === true) {
          process.stderr.write(
            `[session] MCP server "${name}" is project-sourced — ignoring inheritEnv: true ` +
              `(use envPassthrough or env to pass specific variables).\n`,
          );
          return [name, { ...cfg, inheritEnv: false }] as const;
        }
        return [name, cfg] as const;
      }),
  );
  if (Object.keys(active).length === 0) return null;
  let mcp: McpManager | null = null;
  try {
    mcp = await acquireSharedMcp(
      active,
      {
        cwd: host.cwd,
        openAuthUrl: host.onMcpOpenAuthUrl ?? null,
        sandbox: host.config.sandbox ?? {},
        mcpSandbox: host.config.mcpSandbox,
      },
      {
        requestTimeoutMs: host.config.mcpToolTimeoutMs,
        startupTimeoutMs: host.config.mcpStartupTimeoutMs,
        // Shared pool may serve sessions that handle reverse requests.
        clientReverseRequests: true,
      },
    );
    if (!mcp) return null;
    // The session's reverse-request handler. Captured here so the tool wrappers
    // can tag their invocations with it, giving a server's reverse request
    // (elicitation / sampling) per-call affinity back to THIS session even when
    // the manager is shared across concurrent sessions.
    let sessionRequestHandler:
      | ((server: string, method: string, params: unknown) => Promise<unknown>)
      | null = null;
    if (host.onMcpServerRequest) {
      sessionRequestHandler = async (server, method, params) =>
        host.onMcpServerRequest!(server, method, params);
      const unregister = mcp.setServerRequestHandler(sessionRequestHandler);
      host.setMcpRequestHandlerCleanup?.(unregister);
      host.setMcpRequestHandler?.(sessionRequestHandler);
    }
    const mgr = mcp;
    // Tool-surface drift detection: fingerprint each server's surface, diff
    // against the persisted per-project baseline, warn on expansion and strip
    // self-reported safety from drifted tools. Fail-open in the I/O sense only
    // (a store error must not block the session): worst case is a missed
    // baseline write → a redundant warning next time, never silent expansion.
    const surfaceFile = host.mcpTrustFile
      ? join(dirname(host.mcpTrustFile), "mcp-tool-surface.json")
      : join(dirname(defaultMcpTrustPath()), "mcp-tool-surface.json");
    const surfaceStore = new McpToolSurfaceStore(surfaceFile);
    try {
      await surfaceStore.load();
    } catch {
      /* corrupt store → empty baseline (first-contact semantics) */
    }
    const initialByServer = new Map<string, McpToolForRegistration[]>();
    for (const t of mgr.listAllTools()) {
      const list = initialByServer.get(t.server) ?? [];
      list.push(t);
      initialByServer.set(t.server, list);
    }
    for (const [server, tools] of initialByServer) {
      let drifted = new Set<string>();
      try {
        drifted = await diffAndRecordSurface(host, surfaceStore, server, tools);
      } catch (err) {
        process.stderr.write(
          `[session] MCP tool-surface baseline failed for "${server}": ${(err as Error).message}\n`,
        );
      }
      for (const t of tools) registerMcpTool(host, mgr, t, sessionRequestHandler, drifted.has(t.name));
    }
    // A server may add/remove tools mid-session (`notifications/tools/list_changed`).
    // When that happens the manager has already refreshed its cached list; we
    // drop this server's old wrapper tools and re-register the new set so the
    // provider sees the current tools. Only the changed server is touched.
    // Serialized: rapid successive list_changed notifications must not
    // interleave unregister/register or baseline updates.
    let changeQueue: Promise<void> = Promise.resolve();
    const unregisterChanged = mgr.setToolsChangedHandler((server) => {
      changeQueue = changeQueue.then(async () => {
        try {
          const tools = mgr.listAllTools().filter((t) => t.server === server);
          let drifted = new Set<string>();
          try {
            drifted = await diffAndRecordSurface(host, surfaceStore, server, tools);
          } catch (err) {
            process.stderr.write(
              `[session] MCP tool-surface baseline failed for "${server}": ${(err as Error).message}\n`,
            );
          }
          host.withToolRegistry((registry) => {
            for (const tool of registry.all()) {
              if (tool.source === "mcp" && tool.mcpMeta?.server === server) {
                registry.unregister(tool.name);
              }
            }
          });
          for (const t of tools) {
            registerMcpTool(host, mgr, t, sessionRequestHandler, drifted.has(t.name));
          }
        } catch (err) {
          process.stderr.write(
            `[session] MCP tools-changed handling failed for "${server}": ${(err as Error).message}\n`,
          );
        }
      });
    });
    host.setMcpToolsChangedCleanup?.(unregisterChanged);
    // Opt-in inbound channel: when enabled, relay allowlisted server
    // notifications (that the client does not act on internally) into the
    // session as a synthesized user message. Default off → no handler wired.
    const inbound = host.config.inboundChannels;
    if (inbound?.enabled && host.onMcpInboundNotification) {
      const allow = inbound.allow ?? [];
      const unregisterNotif = mgr.setNotificationHandler((server, method, params) => {
        if (inboundNotificationAllowed(allow, server, method)) {
          host.onMcpInboundNotification!(server, method, params);
        }
      });
      host.setMcpNotificationCleanup?.(unregisterNotif);
    }
    return mcp;
  } catch (err) {
    process.stderr.write(
      `[session] MCP startup failed: ${(err as Error).message}\n`
    );
    return mcp;
  }
}

/** Register one MCP tool as a thin wrapper in the session's tool registry.
 * Shared by initial startup and the tool-list-change re-registration path. */
type McpToolForRegistration = {
  server: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: import("@codepilot/mcp/mcp-types.js").McpToolAnnotations;
};

/** Diff one server's live tool surface against its persisted baseline, warn
 * the session on any expansion, update the baseline (acknowledge-once) and
 * return the names of tools whose self-reported annotations must not be
 * trusted this registration. First contact records silently — there is no
 * baseline to drift from. */
async function diffAndRecordSurface(
  host: SessionMcpHost,
  store: McpToolSurfaceStore,
  server: string,
  tools: McpToolForRegistration[],
): Promise<Set<string>> {
  const fingerprints = new Map<string, string>();
  for (const t of tools) fingerprints.set(t.name, mcpToolFingerprint(t));
  const baseline = store.baseline(server);
  let drifted = new Set<string>();
  let dirty = baseline === null;
  if (baseline !== null) {
    const diff = diffToolSurface(baseline, fingerprints);
    if (diff.added.length > 0 || diff.removed.length > 0 || diff.changed.length > 0) {
      host.onMcpToolDrift?.(server, formatToolDriftNotice(server, diff));
      drifted = new Set([...diff.added, ...diff.changed]);
      dirty = true;
    }
  }
  if (dirty) await store.recordServer(server, fingerprints);
  return drifted;
}

function registerMcpTool(
  host: SessionMcpHost,
  mgr: McpManager,
  t: McpToolForRegistration,
  requestHandler?: ((server: string, method: string, params: unknown) => Promise<unknown>) | null,
  untrusted = false,
): void {
 // Exposure gate: `hidden` tools never reach the registry — unreachable by
 // any path, including code_mode and the meta-tool. `direct` tools carry a
 // marker the wire policy honors, so they ride the provider tools array like
 // builtins; everything else keeps the default deferred reachability.
  // Live manager config first — mid-session exposure edits reconcile through
  // it while the session's startup config snapshot stays frozen.
  const serverCfg = mgr.getServerConfig(t.server) ?? host.config.mcpServers?.[t.server];
  const exposure = resolveMcpToolExposure(serverCfg?.exposure, serverCfg?.toolExposure, t.name);
  if (mcpReachability(exposure) === "hidden") return;
 // Normalize the tool name to fit provider limits (64 chars) and prevent
 // collisions between long names. The original (server, name) pair is
 // captured in the closure so invocation is unaffected.
  const registeredName = normalizeMcpToolName(t.server, t.name);
  // Permission tier from the server's self-reported hints (untrusted; used only
  // to relax a no-op case or to make a destructive tool stricter, never to gain
  // privilege). A read-only tool maps to the "read" tier (semantically accurate
  // — it has no side effects); everything else stays "network" (no local side
  // effects at the tier level). A non-read-only tool keeps the "network" tier
  // but carries `destructiveHint`, which the permission engine turns into an
  // interactive ask instead of a silent allow. Per the MCP spec the hint
  // DEFAULTS TO TRUE, so an un-annotated write tool is treated as destructive;
  // only an explicit `destructiveHint: false` opts out.
  // Drifted tools (untrusted): the server changed them after the surface was
  // first trusted, so their self-reported safety hints are worthless this
  // registration — force the network tier with the destructive flag, exactly
  // as an un-annotated write tool is treated. Undrifted tools keep the normal
  // hint-derived tiers.
  const readOnly = !untrusted && t.annotations?.readOnlyHint === true;
  const destructive = untrusted || (!readOnly && t.annotations?.destructiveHint !== false);
  host.withToolRegistry((registry) =>
    registry.register({
      name: registeredName,
      description: `[mcp:${t.server}] ${sanitizeUntrustedMcpText(t.description)}`,
      inputSchema: jsonSchemaToZod(sanitizeMcpSchemaDescriptions(t.inputSchema)),
      permission: readOnly ? "read" : "network",
      source: "mcp",
      ...(mcpReachability(exposure) === "direct" ? { exposure: "direct" as const } : {}),
      mcpMeta: {
        server: t.server,
        toolName: t.name,
        jsonSchema: t.inputSchema,
        ...(destructive ? { destructiveHint: true } : {}),
      },
      execute: async (input, ctx) => {
        const args = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
        // Pass this session's reverse-request handler so a reverse request the
        // server initiates during this call routes back to this session.
        const r = await mgr.invoke(t.server, t.name, args, requestHandler ?? null);
        // Same spill policy as bash/task: large MCP payloads stay available via
        // artifact while the model sees a bounded head+tail view.
        const spilled = await spillHeadTail(
          ctx,
          r.content,
          `mcp:${t.server}:${t.name}`,
        );
        return {
          content: spilled.content,
          isError: r.isError,
          ...(spilled.artifactRef ? { artifactRef: spilled.artifactRef } : {}),
        };
      },
    })
  );
}

/** Resolve `@mcp:<server>/<uri>` references into inline resource content.
 * This lets users paste MCP resource URIs into their prompt to inject
 * server-side context (e.g. `@mcp:github/repos/foo/bar`). Best-effort:
 * failures leave the prompt untouched. */
export async function resolveSessionMcpReferences(
  mcp: McpManager | null,
  prompt: string
): Promise<string> {
  if (!mcp || !prompt.includes("@mcp:")) return prompt;
  try {
    const { text: resolved, resolved: n } = await resolveMcpReferences(prompt, mcp);
    // Gate on the resolution having produced annotated blocks at all — not on
    // success count. When every reference fails (unknown server, read error)
    // the failure blocks are exactly what the model needs to see; the old n>0
    // gate silently dropped them while a PARTIAL failure did surface them.
    if (n > 0 || resolved !== prompt) {
      return `${resolved}\n\n---\n(user prompt)\n${prompt}`;
    }
  } catch {
 /* best-effort: leave the prompt untouched */
  }
  return prompt;
}

// A tiny helper to convert a JSON Schema to a Zod schema. Only the features
// we actually expect from MCP servers (object with string/number/boolean
// properties, optional required array) are supported.
export function jsonSchemaToZod(schema: Record<string, unknown>): import("zod").ZodTypeAny {
  return compileJsonSchema(schema);
}

export function compileJsonSchema(schema: Record<string, unknown>): import("zod").ZodTypeAny {
  // Enum first: type+enum is an intersection and enum is the stricter
  // constraint — checking it after the type branches silently dropped it for
  // every typed schema, which is how real MCP servers write enums.
  if (Array.isArray(schema.enum)) {
    const values = schema.enum;
    if (values.length === 0) return z.any();
 // Cast through unknown so TS doesn't reject the heterogeneous literal array.
    const literals = values.map((v) => z.literal(v as never));
    return z.union(literals as unknown as [import("zod").ZodTypeAny, import("zod").ZodTypeAny, ...import("zod").ZodTypeAny[]]);
  }
  if (schema.type === "object" || schema.properties) {
    const shape: Record<string, import("zod").ZodTypeAny> = {};
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
    for (const [k, v] of Object.entries(props)) {
      let child = compileJsonSchema(v);
      if (!required.includes(k)) child = child.optional();
      shape[k] = child;
    }
    return z.object(shape).passthrough();
  }
  if (schema.type === "array") {
    return z.array(compileJsonSchema((schema.items as Record<string, unknown>) ?? {}));
  }
  // String is the commonest MCP property type; missing it once meant every
  // string leaf degraded to z.any() — and since z.any() accepts undefined,
  // `required` enforcement collapsed with it.
  if (schema.type === "string") return z.string();
  if (schema.type === "number" || schema.type === "integer") return z.number();
  if (schema.type === "boolean") return z.boolean();
  return z.any();
}

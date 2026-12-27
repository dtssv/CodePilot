import {
  approveProjectMcpServerForCwd,
  authorizeMcpServer,
  describeMcp,
  inspectMcpServer,
  installMcpJson,
  listInstalledMcpServers,
  listMcpMarkets,
  listProjectMcpServersForCwd,
  resolveMcpToolExposure,
  setMcpServerEnabled,
} from "@codepilot/core";
import { ErrorCode, RpcError } from "../../rpc.js";
import type { ServerContext } from "../context.js";
import { type McpOauthEntry, type McpOauthState, makeMcpOpenAuthUrl, mcpOauthByName } from "../mcpOpenAuth.js";
import { liveSessionOrThrow } from "./session.js";

export async function handleMcpMarkets(): Promise<{
  markets: Awaited<ReturnType<typeof listMcpMarkets>>;
}> {
  return { markets: await listMcpMarkets() };
}

export async function handleMcpInstallJson(p: { json?: string | undefined; name?: string | undefined }): Promise<Awaited<ReturnType<typeof installMcpJson>>> {
  if (!p?.json?.trim()) throw new RpcError(ErrorCode.InvalidParams, "json required");
  return installMcpJson(p.json, { name: p.name });
}

export async function handleMcpList(): Promise<{
  servers: Awaited<ReturnType<typeof listInstalledMcpServers>>;
}> {
  return { servers: await listInstalledMcpServers() };
}

export async function handleMcpSetEnabled(p: { name?: string | undefined; enabled: boolean }): Promise<{ name: string; enabled: boolean; message: string }> {
  if (!p?.name?.trim()) throw new RpcError(ErrorCode.InvalidParams, "name required");
  return setMcpServerEnabled(p.name, p.enabled);
}

export function handleMcpInspect(ctx: ServerContext, p: { name?: string | undefined }): Promise<Awaited<ReturnType<typeof inspectMcpServer>>> {
  if (!p?.name?.trim()) throw new RpcError(ErrorCode.InvalidParams, "name required");
  return inspectMcpServer(p.name, {
    cwd: ctx.defaultCwd,
    openAuthUrl: makeMcpOpenAuthUrl(ctx),
  });
}

export async function handleMcpListProject(
  ctx: ServerContext,
  p: { cwd?: string | undefined },
): Promise<{
  servers: Awaited<ReturnType<typeof listProjectMcpServersForCwd>>;
}> {
  return {
    servers: await listProjectMcpServersForCwd(p?.cwd ?? ctx.defaultCwd),
  };
}

export async function handleMcpApproveProject(
  ctx: ServerContext,
  p: { name?: string | undefined; cwd?: string | undefined },
): Promise<{ name: string; message: string }> {
  if (!p?.name?.trim()) throw new RpcError(ErrorCode.InvalidParams, "name required");
  await approveProjectMcpServerForCwd(p.cwd ?? ctx.defaultCwd, p.name);
  return {
    name: p.name,
    message: `Approved project MCP server "${p.name}". New sessions may launch it.`,
  };
}

export async function handleMcpOauthStart(
  ctx: ServerContext,
  params: { name?: string | undefined },
): Promise<{
  state: McpOauthState;
  url?: string | undefined;
  error?: string | undefined;
}> {
  const name = params?.name?.trim();
  if (!name) throw new RpcError(ErrorCode.InvalidParams, "name required");
  const existing = mcpOauthByName.get(name);
  if (existing?.state === "pending" && existing.running) {
    return { state: "pending", url: existing.url, error: existing.error };
  }
  const entry: McpOauthEntry = { state: "pending" };
  mcpOauthByName.set(name, entry);
  entry.running = (async () => {
    try {
      const r = await authorizeMcpServer(name, {
        cwd: ctx.defaultCwd,
        openAuthUrl: makeMcpOpenAuthUrl(ctx),
      });
      const cur = mcpOauthByName.get(name);
      if (!cur || cur.state === "idle") return; // cancelled
      if (r.authorized) {
        mcpOauthByName.set(name, { state: "authorized", url: cur.url });
      } else {
        mcpOauthByName.set(name, {
          state: "error",
          url: cur.url,
          error: r.error ?? "授权失败",
        });
      }
    } catch (err) {
      const cur = mcpOauthByName.get(name);
      if (!cur || cur.state === "idle") return;
      mcpOauthByName.set(name, {
        state: "error",
        url: cur.url,
        error: (err as Error).message,
      });
    }
  })();
  return { state: "pending", url: entry.url };
}

export function handleMcpOauthStatus(p: { name?: string | undefined }): {
  state: McpOauthState;
  url?: string | undefined;
  error?: string | undefined;
} {
  if (!p?.name?.trim()) throw new RpcError(ErrorCode.InvalidParams, "name required");
  const entry = mcpOauthByName.get(p.name.trim());
  if (!entry) return { state: "idle" as const };
  return { state: entry.state, url: entry.url, error: entry.error };
}

export function handleMcpOauthCancel(p: { name?: string | undefined }): {
  state: McpOauthState;
} {
  if (!p?.name?.trim()) throw new RpcError(ErrorCode.InvalidParams, "name required");
  const name = p.name.trim();
  mcpOauthByName.set(name, { state: "idle" });
  return { state: "idle" as const };
}

/** Live runtime status for the session's MCP manager: per-server connectivity,
 * advertised capability counts, startup errors, and config-disabled entries. */
export async function handleMcpRuntime(
  ctx: ServerContext,
  params: { sessionId: string },
): Promise<{
  summary: ReturnType<typeof describeMcp>;
  disabled: string[];
  configured: string[];
  exposure: Record<string, string>;
  toolExposure: Record<string, Record<string, string>>;
}> {
  const session = liveSessionOrThrow(ctx, params.sessionId);
  const manager = session.introspection.getMcpManager();
  const configured =
    (
      session.meta.getConfig() as {
        mcpServers?: Record<string, Record<string, unknown>> | undefined;
      }
    ).mcpServers ?? {};
  const disabled = Object.entries(configured)
    .filter(([, raw]) => raw && typeof raw === "object" && (raw as { disabled?: unknown | undefined }).disabled === true)
    .map(([name]) => name);
  // Exposure rides the live manager config (mid-session edits reconcile
  // there); servers the manager never started fall back to the file config.
  const exposure: Record<string, string> = {};
  for (const name of Object.keys(configured)) {
    const live = manager?.getServerConfig(name)?.exposure ?? configured[name]?.exposure;
    if (typeof live === "string") exposure[name] = live;
  }
  // Per-tool overrides ride the same live-first rule as the server level.
  const toolExposure: Record<string, Record<string, string>> = {};
  for (const name of Object.keys(configured)) {
    const live = manager?.getServerConfig(name)?.toolExposure ?? configured[name]?.toolExposure;
    if (live && typeof live === "object") {
      toolExposure[name] = { ...(live as Record<string, string>) };
    }
  }
  return {
    summary: describeMcp(manager),
    disabled,
    configured: Object.keys(configured),
    exposure,
    toolExposure,
  };
}

/** Write one tool's exposure override to the defining config file, then
 * reconcile the running manager — re-registration applies the new
 * reachability without a session restart. */
export async function handleMcpToolExposureLive(
  ctx: ServerContext,
  params: {
    sessionId: string;
    name?: string | undefined;
    tool?: string | undefined;
    exposure?: string | undefined;
  },
): Promise<{ ok: true }> {
  if (!params?.name?.trim()) throw new RpcError(ErrorCode.InvalidParams, "name required");
  if (!params?.tool?.trim()) throw new RpcError(ErrorCode.InvalidParams, "tool required");
  const valid = ["direct", "codemode", "deferred", "hidden"];
  if (params.exposure !== undefined && !valid.includes(params.exposure)) {
    throw new RpcError(ErrorCode.InvalidParams, `exposure must be one of ${valid.join(", ")}`);
  }
  const session = liveSessionOrThrow(ctx, params.sessionId);
  const manager = session.introspection.getMcpManager();
  if (!manager) throw new RpcError(ErrorCode.InvalidParams, "MCP is not configured for this session");
  const name = params.name.trim();
  const tool = params.tool.trim();
  const exposure = params.exposure as "direct" | "codemode" | "deferred" | "hidden" | undefined;
  const { setMcpToolExposureInConfig } = await import("@codepilot/core");
  await setMcpToolExposureInConfig(session.getCwd(), name, tool, exposure);
  const configured =
    (
      session.meta.getConfig() as {
        mcpServers?: Record<string, Record<string, unknown>> | undefined;
      }
    ).mcpServers ?? {};
  const entry = { ...(configured[name] ?? {}) };
  const map = {
    ...((entry.toolExposure as Record<string, unknown> | undefined) ?? {}),
  };
  if (exposure === undefined) delete map[tool];
  else map[tool] = exposure;
  if (Object.keys(map).length === 0) delete entry.toolExposure;
  else entry.toolExposure = map;
  await manager.setServerConfig(name, entry as never);
  return { ok: true };
}

/** Restart one server in the live session manager. Errors collect inside the
 * manager rather than throwing; the caller reads the outcome back through a
 * fresh mcp/runtime snapshot. */
export async function handleMcpReconnect(ctx: ServerContext, params: { sessionId: string; name?: string | undefined }): Promise<{ ok: true }> {
  if (!params?.name?.trim()) throw new RpcError(ErrorCode.InvalidParams, "name required");
  const session = liveSessionOrThrow(ctx, params.sessionId);
  const manager = session.introspection.getMcpManager();
  if (!manager) throw new RpcError(ErrorCode.InvalidParams, "MCP is not configured for this session");
  await manager.reconnectServer(params.name.trim());
  return { ok: true };
}

/** Enable/disable one server for the live session: persists to the defining
 * config file, then reconciles the running manager so the change applies
 * without a session restart. */
export async function handleMcpToggleLive(
  ctx: ServerContext,
  params: { sessionId: string; name?: string | undefined; enabled: boolean },
): Promise<{ ok: true }> {
  if (!params?.name?.trim()) throw new RpcError(ErrorCode.InvalidParams, "name required");
  const session = liveSessionOrThrow(ctx, params.sessionId);
  const manager = session.introspection.getMcpManager();
  if (!manager) throw new RpcError(ErrorCode.InvalidParams, "MCP is not configured for this session");
  const name = params.name.trim();
  const { setMcpServerEnabledInConfig } = await import("@codepilot/core");
  await setMcpServerEnabledInConfig(session.getCwd(), name, params.enabled);
  const configured =
    (
      session.meta.getConfig() as {
        mcpServers?: Record<string, Record<string, unknown>> | undefined;
      }
    ).mcpServers ?? {};
  if (params.enabled) {
    const entry = { ...(configured[name] ?? {}) };
    delete entry.disabled;
    await manager.setServerConfig(name, entry as never);
  } else {
    await manager.setServerConfig(name, null);
  }
  return { ok: true };
}

/** Delete the server's stored OAuth credentials server-side and reconnect so
 * the live connection drops its token. Unlike sign-in (a browser dance) this
 * round-trips fine for remote sessions — no user interaction needed. */
export async function handleMcpSignoutLive(ctx: ServerContext, params: { sessionId: string; name?: string | undefined }): Promise<{ removed: boolean }> {
  if (!params?.name?.trim()) throw new RpcError(ErrorCode.InvalidParams, "name required");
  const session = liveSessionOrThrow(ctx, params.sessionId);
  const { signOutMcpServer } = await import("@codepilot/core");
  const result = await signOutMcpServer(params.name.trim(), {
    cwd: session.getCwd(),
  });
  const manager = session.introspection.getMcpManager();
  if (manager) await manager.reconnectServer(params.name.trim()).catch(() => undefined);
  return { removed: result.removed };
}

/** Set one server's tool exposure for the live session: persists to the
 * defining config file, then reconciles the running manager — the reconnect
 * re-registers tools under the new reachability. */
export async function handleMcpExposureLive(
  ctx: ServerContext,
  params: {
    sessionId: string;
    name?: string | undefined;
    exposure?: string | undefined;
  },
): Promise<{ ok: true }> {
  if (!params?.name?.trim()) throw new RpcError(ErrorCode.InvalidParams, "name required");
  const valid = ["direct", "codemode", "deferred", "hidden"];
  if (params.exposure !== undefined && !valid.includes(params.exposure)) {
    throw new RpcError(ErrorCode.InvalidParams, `exposure must be one of ${valid.join(", ")}`);
  }
  const session = liveSessionOrThrow(ctx, params.sessionId);
  const manager = session.introspection.getMcpManager();
  if (!manager) throw new RpcError(ErrorCode.InvalidParams, "MCP is not configured for this session");
  const name = params.name.trim();
  const exposure = params.exposure as "direct" | "codemode" | "deferred" | "hidden" | undefined;
  const { setMcpServerExposureInConfig } = await import("@codepilot/core");
  await setMcpServerExposureInConfig(session.getCwd(), name, exposure);
  const configured =
    (
      session.meta.getConfig() as {
        mcpServers?: Record<string, Record<string, unknown>> | undefined;
      }
    ).mcpServers ?? {};
  const entry = { ...(configured[name] ?? {}) };
  if (exposure === undefined) delete entry.exposure;
  else entry.exposure = exposure;
  await manager.setServerConfig(name, entry as never);
  return { ok: true };
}

export function handleMcpResolveToolExposure(params: {
  serverExposure?: "direct" | "codemode" | "deferred" | "hidden" | undefined;
  toolExposure?: Record<string, "direct" | "codemode" | "deferred" | "hidden"> | undefined;
  tool: string;
}): { exposure: "direct" | "codemode" | "deferred" | "hidden" } {
  if (!params?.tool?.trim()) throw new RpcError(ErrorCode.InvalidParams, "tool required");
  return {
    exposure: resolveMcpToolExposure(params.serverExposure, params.toolExposure, params.tool.trim()),
  };
}

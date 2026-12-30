/**
 * Session control handlers: undo/redo, mode/model/permission control, exports and
 * introspection. Split from handlers/session.ts.
 */

import {
  PERMISSION_PRESETS,
  abortUserBash,
  describeAgents,
  describeHooks,
  describeSkills,
  exportSession,
  formatAgents,
  formatHooks,
  formatSkills,
  loadConfigWithSources,
  projectCommandToolGrants,
  shareSessionViaGist,
  type PermissionMode,
  type PermissionPresetName,
  type ProjectTrust,
  type ReasoningEffort,
  type Session,
} from "@codepilot/core";
import { ErrorCode, RpcError } from "../../rpc.js";
import { SUPPORTED_MODES } from "../supportedModes.js";
import { assertInitialized, requireSession, type ServerContext } from "../context.js";
import { liveSessions, queueSessionGoal } from "../liveSessions.js";
import { toSandboxStatusWire, type SandboxStatusWire } from "../sandboxWire.js";
import { type SessionSetModeParams, type SessionSetModelParams, type SessionSetReasoningEffortParams } from "../wireTypes.js";
import { PERMISSION_MODES, assertSessionInGrantScope, isSupportedMode, liveSessionOrThrow } from "./sessionHandlerShared.js";

export async function handleSessionUndo(ctx: ServerContext, params: { sessionId: string }): Promise<{ restored: string[]; deleted: string[]; label: string }> {
  assertInitialized(ctx);
  const live = liveSessions.get(params.sessionId);
  if (!live) throw new RpcError(ErrorCode.InvalidParams, "session not found");
  if (typeof live.session.history.undo !== "function") {
    throw new RpcError(ErrorCode.InvalidRequest, "undo not supported");
  }
  return live.session.history.undo();
}

/** Start a user shell command (`!`/`!!` prompt prefix) on the live session.
 * Acknowledged immediately: execution can be long-lived, and the finished
 * `user_bash` event reaches the client through the session event stream —
 * the same channel that delivers every other event. */
export function handleSessionUserBash(
  ctx: ServerContext,
  params: {
    sessionId: string;
    command: string;
    excludeFromContext?: boolean | undefined;
  },
): { ok: true } {
  const session = liveSessionOrThrow(ctx, params.sessionId);
  if (typeof session.turns.runUserBash !== "function") {
    throw new RpcError(ErrorCode.InvalidRequest, "user bash not supported");
  }
  void session.turns
    .runUserBash(params.command, {
      excludeFromContext: params.excludeFromContext === true,
    })
    .catch(() => undefined);
  return { ok: true };
}

/** Start a user-invoked browser action (`/browser …`) on the live session.
 * Same acknowledgement shape as user bash: the finished `browser_direct`
 * event reaches the client through the session event stream. */
export function handleSessionBrowserDirect(ctx: ServerContext, params: { sessionId: string; line: string }): { ok: true } {
  const session = liveSessionOrThrow(ctx, params.sessionId);
  if (typeof session.turns.runBrowserDirect !== "function") {
    throw new RpcError(ErrorCode.InvalidRequest, "browser direct control not supported");
  }
  void session.turns.runBrowserDirect(params.line).catch(() => undefined);
  return { ok: true };
}

/** Project-trust state for the session's project: what the store says now.
 * `undecided` is the client's cue to ask before treating untrusted as final. */
export function handleSessionProjectTrust(ctx: ServerContext, params: { sessionId: string }): ProjectTrust | Promise<ProjectTrust> {
  const session = liveSessionOrThrow(ctx, params.sessionId);
  if (typeof session.meta?.getProjectTrust !== "function") {
    throw new RpcError(ErrorCode.InvalidRequest, "project trust not supported");
  }
  return session.meta.getProjectTrust();
}

/** Persist a trust decision for the session's project. The session reloads
 * so newly-trusted resources (or their removal) apply immediately. */
export async function handleSessionSetProjectTrust(ctx: ServerContext, params: { sessionId: string; trusted: boolean }): Promise<{ ok: true }> {
  const session = liveSessionOrThrow(ctx, params.sessionId);
  if (typeof session.meta?.setProjectTrust !== "function") {
    throw new RpcError(ErrorCode.InvalidRequest, "project trust not supported");
  }
  await session.meta.setProjectTrust(params.trusted);
  return { ok: true };
}

/** Bookmark a tree node (or clear with no label). Labels are navigation
 * metadata only — they never enter the model view. */
export async function handleSessionSetLabel(
  ctx: ServerContext,
  params: { sessionId: string; nodeId: string; label?: string | undefined },
): Promise<{ ok: true }> {
  const session = liveSessionOrThrow(ctx, params.sessionId);
  if (typeof session.meta?.setLabel !== "function") {
    throw new RpcError(ErrorCode.InvalidRequest, "labels not supported");
  }
  await session.meta.setLabel(params.nodeId, params.label);
  return { ok: true };
}

/** Kill every user shell command running on the live session; each close
 * handler settles with `cancelled: true` so the transcript stays honest. */
export function handleSessionAbortUserBash(ctx: ServerContext, params: { sessionId: string }): { killed: number } {
  const session = liveSessionOrThrow(ctx, params.sessionId);
  return { killed: abortUserBash(session as never) };
}

export async function handleSessionRedo(ctx: ServerContext, params: { sessionId: string }): Promise<{ restored: string[]; deleted: string[]; label: string }> {
  assertInitialized(ctx);
  const live = liveSessions.get(params.sessionId);
  if (!live) throw new RpcError(ErrorCode.InvalidParams, "session not found");
  if (typeof live.session.history.redo !== "function") {
    throw new RpcError(ErrorCode.InvalidRequest, "redo not supported");
  }
  return live.session.history.redo();
}

export async function handleSessionSetPermissionMode(
  ctx: ServerContext,
  params: { sessionId: string; mode: PermissionMode },
): Promise<{ mode: PermissionMode }> {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  if (!PERMISSION_MODES.has(params.mode)) {
    throw new RpcError(ErrorCode.InvalidParams, `mode must be one of: ${[...PERMISSION_MODES].join(", ")}`);
  }
  const session = liveSessionOrThrow(ctx, params.sessionId);
  const mode = await session.permissions.setPermissionMode(params.mode);
  // Future sessions opened over this connection inherit the user's latest
  // explicit posture instead of the initial connection default.
  ctx.defaultPermissionMode = mode;
  return { mode };
}

export async function handleSessionSetPreset(
  ctx: ServerContext,
  params: { sessionId: string; preset: PermissionPresetName },
): Promise<{
  preset: PermissionPresetName;
  permissionMode: PermissionMode;
  sandbox: SandboxStatusWire;
}> {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  if (!(params.preset in PERMISSION_PRESETS)) {
    throw new RpcError(ErrorCode.InvalidParams, `preset must be one of: ${Object.keys(PERMISSION_PRESETS).join(", ")}`);
  }
  const session = liveSessionOrThrow(ctx, params.sessionId);
  const out = (await session.permissions.setPreset(params.preset)) as {
    preset: PermissionPresetName;
    permissionMode: PermissionMode;
    sandbox: import("@codepilot/core").SandboxStatus;
  };
  ctx.defaultPermissionMode = out.permissionMode;
  return {
    preset: out.preset,
    permissionMode: out.permissionMode,
    sandbox: toSandboxStatusWire(out.sandbox),
  };
}

export function handleSessionGetPermissionProfile(ctx: ServerContext, params: { sessionId: string }): { profile: import("@codepilot/core").PermissionProfile } {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  const session = liveSessionOrThrow(ctx, params.sessionId);
  return { profile: session.permissions.getPermissionProfile() };
}

/**
 * `session/environment`: the composite session-header answer — model/provider
 * in effect, display-safe search backend projection, and the resolved
 * permission/sandbox profile. One server-computed response so thin clients
 * never assemble (or diverge over) fragments themselves.
 */
export function handleSessionGetEnvironment(
  ctx: ServerContext,
  params: { sessionId: string },
): {
  model: string;
  providerId?: string | undefined;
  provider?: string | undefined;
  search: {
    backend: string;
    mode: "auto" | "explicit";
    keyed: boolean;
    engineId?: string | undefined;
  };
  profile: import("@codepilot/core").PermissionProfile;
} {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  const session = liveSessionOrThrow(ctx, params.sessionId);
  // Single composition source: the session introspection domain — in-process
  // clients read the same answer directly, so local and remote rendering can
  // never diverge.
  return session.introspection.getEnvironment();
}

export function handleSessionGetSandboxStatus(ctx: ServerContext, params: { sessionId: string }): { sandbox: SandboxStatusWire } {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  const session = liveSessionOrThrow(ctx, params.sessionId);
  return { sandbox: toSandboxStatusWire(session.sandbox.getSandboxStatus()) };
}

export async function handleSessionExport(
  ctx: ServerContext,
  params: {
    sessionId: string;
    format?: "markdown" | "jsonl" | "invocations" | "html" | undefined;
  },
): Promise<{
  format: "markdown" | "jsonl" | "invocations" | "html";
  body: string;
  suggestedName: string;
}> {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  await assertSessionInGrantScope(ctx, params.sessionId);
  const format = params.format === "jsonl" || params.format === "invocations" || params.format === "html" ? params.format : "markdown";
  const body = await exportSession(params.sessionId, format);
  const ext = format === "markdown" ? "md" : format === "jsonl" ? "jsonl" : format === "html" ? "html" : "invocations.jsonl";
  return {
    format,
    body,
    suggestedName: `codepilot-session-${params.sessionId}.${ext}`,
  };
}

export function handleSessionGoal(
  ctx: ServerContext,
  params: {
    sessionId: string;
    objective: string;
    maxRounds?: number | undefined;
  },
): { accepted: true; running: boolean } {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  const objective = typeof params.objective === "string" ? params.objective.trim() : "";
  if (!objective) throw new RpcError(ErrorCode.InvalidParams, "objective required");
  const session = liveSessionOrThrow(ctx, params.sessionId);
  return queueSessionGoal(ctx, session, {
    objective,
    ...(typeof params.maxRounds === "number" ? { maxRounds: params.maxRounds } : {}),
  });
}

export function handleSessionDescribeHooks(ctx: ServerContext, params: { sessionId: string }): { text: string } {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  const session = liveSessionOrThrow(ctx, params.sessionId);
  return {
    text: formatHooks(describeHooks(session.introspection.getHookEngine())),
  };
}

export async function handleSessionDescribeAgents(
  ctx: ServerContext,
  params: { sessionId?: string | undefined; cwd?: string | undefined },
): Promise<{ text: string }> {
  assertInitialized(ctx);
  let cwd = params?.cwd;
  if (!cwd && params?.sessionId) {
    cwd = liveSessionOrThrow(ctx, params.sessionId).getCwd();
  }
  if (!cwd) cwd = ctx.defaultCwd;
  return { text: formatAgents(await describeAgents(cwd)) };
}

export async function handleSessionDescribeSkills(
  ctx: ServerContext,
  params: { sessionId?: string | undefined; cwd?: string | undefined },
): Promise<{ text: string }> {
  assertInitialized(ctx);
  let cwd = params?.cwd;
  if (!cwd && params?.sessionId) {
    cwd = liveSessionOrThrow(ctx, params.sessionId).getCwd();
  }
  if (!cwd) cwd = ctx.defaultCwd;
  return { text: formatSkills(await describeSkills(cwd)) };
}

export async function handleSessionShare(
  ctx: ServerContext,
  params: { sessionId: string },
): Promise<{ ok: true; gistUrl: string; gistId: string } | { ok: false; reason: string; detail: string }> {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  await assertSessionInGrantScope(ctx, params.sessionId);
  const share = await shareSessionViaGist(params.sessionId);
  if (share.ok) return { ok: true, gistUrl: share.gistUrl, gistId: share.gistId };
  return { ok: false, reason: share.reason, detail: share.detail };
}

export async function handleSessionCommandGrants(
  ctx: ServerContext,
  params: { sessionId?: string | undefined; cwd?: string | undefined },
): Promise<{ grants: Array<{ name: string; allowedTools: string[] }> }> {
  assertInitialized(ctx);
  let cwd = params?.cwd;
  if (!cwd && params?.sessionId) {
    cwd = liveSessionOrThrow(ctx, params.sessionId).getCwd();
  }
  if (!cwd) cwd = ctx.defaultCwd;
  const grants = await projectCommandToolGrants(cwd);
  return {
    grants: grants.map((g) => ({
      name: g.name,
      allowedTools: [...g.allowedTools],
    })),
  };
}

/**
 * `session/setModel`: switch model (and optionally provider preset) at runtime.
 */
export async function handleSessionSetModel(
  ctx: ServerContext,
  params: SessionSetModelParams,
): Promise<{
  model: string;
  providerId?: string | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
}> {
  assertInitialized(ctx);
  if (!params?.sessionId || !params.model) {
    throw new RpcError(ErrorCode.InvalidParams, "sessionId and model required");
  }
  const session = requireSession(ctx, params.sessionId);
  // Settings may have added providers after this session was created — refresh
  // the preset map from disk so cross-provider picks don't fail.
  if (params.providerId) {
    try {
      const loaded = await loadConfigWithSources(ctx.defaultCwd);
      if (loaded.config.providers) {
        session.models.mergeProviders(loaded.config.providers);
      }
    } catch {
      /* best-effort */
    }
  }
  if (params.providerId) {
    await session.models.setEndpoint({
      model: params.model,
      providerId: params.providerId,
    });
  } else {
    await session.models.setModel(params.model);
  }
  if (params.reasoningEffort !== undefined) {
    await session.models.setReasoningEffort(params.reasoningEffort === null ? undefined : params.reasoningEffort);
  }
  return {
    model: session.models.getModel(),
    providerId: session.models.getProviderId(),
    reasoningEffort: session.models.getReasoningEffort(),
  };
}

/**
 * `session/setReasoningEffort`: change thinking intensity in place, so the
 * intensity control does not have to re-send the model to take effect.
 */
export async function handleSessionSetReasoningEffort(
  ctx: ServerContext,
  params: SessionSetReasoningEffortParams,
): Promise<{ reasoningEffort?: ReasoningEffort | undefined }> {
  assertInitialized(ctx);
  if (!params?.sessionId) {
    throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  }
  const session = requireSession(ctx, params.sessionId);
  await session.models.setReasoningEffort(params.reasoningEffort === null ? undefined : params.reasoningEffort);
  return { reasoningEffort: session.models.getReasoningEffort() };
}

export async function handleSessionGetEndpoint(
  ctx: ServerContext,
  params: { sessionId: string },
): Promise<{
  model: string;
  providerId?: string | undefined;
  provider?: string | undefined;
  baseURL?: string | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
}> {
  assertInitialized(ctx);
  if (!params?.sessionId) {
    throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  }
  const session = requireSession(ctx, params.sessionId);
  const cfg = session.meta.getConfig();
  return {
    model: session.models.getModel(),
    providerId: session.models.getProviderId(),
    provider: cfg.provider,
    baseURL: cfg.baseURL,
    reasoningEffort: session.models.getReasoningEffort(),
  };
}

/**
 * `session/getCacheWaste`: cache-waste attribution for the session — per-miss
 * causes (idle expiry / model switch / prefix drift), re-billed tokens and
 * dollar cost. Pure read over the session's recorded per-turn usage.
 */
export async function handleSessionGetCacheWaste(
  ctx: ServerContext,
  params: { sessionId: string },
): Promise<Awaited<ReturnType<Session["introspection"]["getCacheWaste"]>>> {
  assertInitialized(ctx);
  if (!params?.sessionId) {
    throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  }
  const session = requireSession(ctx, params.sessionId);
  return session.introspection.getCacheWaste();
}

/**
 * `session/getUsage`: token/cost accounting and delegated-execution rows.
 * Server-side projection because the authoritative JSONL can contain branch
 * spend a thin client does not replay into its visible transcript.
 */
export async function handleSessionGetUsage(ctx: ServerContext, params: { sessionId: string }): Promise<ReturnType<Session["getUsage"]>> {
  assertInitialized(ctx);
  if (!params?.sessionId) {
    throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  }
  const session = requireSession(ctx, params.sessionId);
  return session.introspection.getUsage();
}

/**
 * `session/getBudgetReport`: output-budget attribution — per-tool/per-target
 * offload volumes and the largest payloads. Pure projection over the
 * session's durable offload records.
 */
export async function handleSessionGetBudgetReport(
  ctx: ServerContext,
  params: { sessionId: string },
): Promise<Awaited<ReturnType<Session["introspection"]["getBudgetReport"]>>> {
  assertInitialized(ctx);
  if (!params?.sessionId) {
    throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  }
  const session = requireSession(ctx, params.sessionId);
  return session.introspection.getBudgetReport();
}

/**
 * `session/setMode`: switch a session's collaboration mode at runtime.
 * The session emits a `mode` event on its event stream so subscribers
 * observe the change without polling.
 */
export async function handleSessionSetMode(ctx: ServerContext, params: SessionSetModeParams): Promise<Record<string, never>> {
  assertInitialized(ctx);
  if (!params?.sessionId) {
    throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  }
  if (!isSupportedMode(params.mode)) {
    throw new RpcError(ErrorCode.InvalidParams, `unsupported mode: ${String(params.mode)}`, { supported: SUPPORTED_MODES });
  }
  const session = ctx.sessions.get(params.sessionId);
  if (!session) {
    throw new RpcError(ErrorCode.SessionNotFound, `session not found: ${params.sessionId}`);
  }
  await session.modes.setAgentMode(params.mode);
  return {};
}

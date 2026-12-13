/**
 * Shared helpers for session handlers: session resolution, grant-scope assertion,
 * mode merging, history slicing. Split from handlers/session.ts.
 */

import { loadCwdFromDisk, normalizeCwd, type AgentMode, type CodepilotConfig, type DiagnosticsProvider, type Event, type PermissionMode, type Session } from "@codepilot/core";
import { ErrorCode, RpcError } from "../../rpc.js";
import { SUPPORTED_MODES } from "../supportedModes.js";
import { assertInitialized, grantAllowedCwds, type ServerContext } from "../context.js";
import { liveSessions } from "../liveSessions.js";
import { DEFAULT_RESUME_HISTORY_LIMIT, type DiagnosticsRequestParams, type DiagnosticsRequestResult, type PermissionRuleEffect, type SessionHistoryResult } from "../wireTypes.js";

export function makeDiagnosticsProvider(ctx: ServerContext, getSession: () => Session): DiagnosticsProvider {
  const ask = (path?: string): Promise<DiagnosticsRequestResult> => {
    const params: DiagnosticsRequestParams = {
      sessionId: getSession().id,
      ...(path ? { path } : {}),
    };
    return ctx.peer
      .request<DiagnosticsRequestParams, DiagnosticsRequestResult>("diagnostics/request", params)
      .catch(() => ({ unavailable: true }) as DiagnosticsRequestResult);
  };
  return {
    async forFile(path) {
      const res = await ask(path);
      return res.unavailable ? null : (res.diagnostics ?? []);
    },
    async forWorkspace() {
      const res = await ask();
      return res.unavailable ? null : (res.files ?? []);
    },
  };
}

export function liveSessionOrThrow(ctx: ServerContext, sessionId: string): Session {
  assertInitialized(ctx);
  const live = liveSessions.get(sessionId);
  if (!live) throw new RpcError(ErrorCode.InvalidParams, "session not found");
  return live.session;
}

export const PERMISSION_MODES = new Set<PermissionMode>([
  "ask",
  "auto-edit",
  "yolo",
  "auto",
  "dont-ask",
]);

export function isSupportedMode(value: unknown): value is AgentMode {
  return (
    typeof value === "string" &&
    (SUPPORTED_MODES as string[]).includes(value)
  );
}

export function assertRuleEffect(effect: unknown): PermissionRuleEffect {
  if (effect === "allow" || effect === "ask" || effect === "deny") return effect;
  throw new RpcError(ErrorCode.InvalidParams, `invalid effect: ${String(effect)}`);
}

/**
 * Slice a recent tail of the display history for fast resume. Prefer starting
 * at a user-message boundary so the first painted turn is coherent. `limit`
 * 0 / negative → full history.
 */
export function sliceHistoryTail(
  events: Event[],
  limit: number = DEFAULT_RESUME_HISTORY_LIMIT,
): { events: Event[]; historyTruncated: boolean; historyBefore?: number } {
  if (!Number.isFinite(limit) || limit <= 0 || events.length <= limit) {
    return { events, historyTruncated: false };
  }
  let start = events.length - limit;
  for (let i = start; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "message" && e.role === "user") {
      start = i;
      break;
    }
  }
  if (start <= 0) return { events, historyTruncated: false };
  return {
    events: events.slice(start),
    historyTruncated: true,
    historyBefore: start,
  };
}

/** Older page ending at `before` (exclusive), same boundary preference. */
export function sliceHistoryBefore(
  events: Event[],
  before: number,
  limit: number = DEFAULT_RESUME_HISTORY_LIMIT,
): SessionHistoryResult {
  const end = Math.max(0, Math.min(Math.floor(before), events.length));
  if (end === 0) return { events: [], historyTruncated: false };
  const cap = !Number.isFinite(limit) || limit <= 0 ? end : Math.floor(limit);
  let start = Math.max(0, end - cap);
  for (let i = start; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "message" && e.role === "user") {
      start = i;
      break;
    }
  }
  return {
    events: events.slice(start, end),
    historyTruncated: start > 0,
    ...(start > 0 ? { historyBefore: start } : {}),
  };
}

/** Merge the session-supplied permission mode into config without overwriting other keys. */
export function mergePermissionMode(
  config: CodepilotConfig | undefined,
  mode: PermissionMode,
): CodepilotConfig {
  return { ...(config ?? {}), permissionMode: mode };
}

/** Merge a per-call `agentMode` override into the effective config. */
export function mergeAgentMode(
  config: CodepilotConfig,
  mode: AgentMode | undefined,
): CodepilotConfig {
  if (!mode) return config;
  return { ...config, agentMode: mode };
}

/**
 * Enforce that a remote grant may only touch sessions in its granted
 * workspaces. No-op for the local (ungranted) connection. Throws if the
 * session's on-disk cwd is outside the grant's cwds.
 */
export async function assertSessionInGrantScope(
  ctx: ServerContext,
  sessionId: string,
): Promise<void> {
  const grant = ctx.remoteGrant;
  if (!grant) return;
  // A live session we already hold is in scope by construction (it was created
  // or resumed through a scoped path). Only disk-backed ids need checking.
  const live = liveSessions.get(sessionId)?.session ?? ctx.sessions.get(sessionId);
  const cwd = live?.cwd ?? (await loadCwdFromDisk(sessionId));
  const allowed = grantAllowedCwds(grant);
  if (!cwd || !allowed.has(normalizeCwd(cwd))) {
    throw new RpcError(
      ErrorCode.InvalidRequest,
      "Remote grant does not authorize this workspace",
    );
  }
}

/**
 * Shared helpers for session handlers: session resolution, grant-scope assertion,
 * mode merging, history slicing. Split from handlers/session.ts.
 */

import {
  type AgentMode,
  type CodepilotConfig,
  type DiagnosticsProvider,
  type Event,
  loadCwdFromDisk,
  normalizeCwd,
  type PermissionMode,
  type Session,
} from "@codepilot/core";
import { ErrorCode, RpcError } from "../../rpc.js";
import { assertInitialized, assertSessionCwdInGrantScope, grantAllowedCwds, type ServerContext } from "../context.js";
import { offloadHistoryEventsMedia } from "../historyMedia.js";
import { liveSessions } from "../liveSessions.js";
import { SUPPORTED_MODES } from "../supportedModes.js";
import {
  DEFAULT_RESUME_HISTORY_LIMIT,
  type DiagnosticsRequestParams,
  type DiagnosticsRequestResult,
  type PermissionRuleEffect,
  type SessionHistoryResult,
} from "../wireTypes.js";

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
  assertSessionCwdInGrantScope(ctx, live.session);
  return live.session;
}

/** Check a live session's workspace before an RPC looks it up by id. A
 * missing entry is left to the caller's reset/not-found path. */
export function assertLiveSessionInGrantScope(ctx: ServerContext, sessionId: string): void {
  const live = liveSessions.get(sessionId);
  if (live) assertSessionCwdInGrantScope(ctx, live.session);
}

export const PERMISSION_MODES = new Set<PermissionMode>(["ask", "auto-edit", "yolo", "auto", "dont-ask"]);

export function isSupportedMode(value: unknown): value is AgentMode {
  return typeof value === "string" && (SUPPORTED_MODES as string[]).includes(value);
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
): {
  events: Event[];
  historyTruncated: boolean;
  historyBefore?: number | undefined;
} {
  if (!Number.isFinite(limit) || limit <= 0 || events.length <= limit) {
    return { events: offloadHistoryEventsMedia(events), historyTruncated: false };
  }
  // Turn-boundary alignment with a hard floor: scan back from the cap for
  // the user message opening the straddled turn (complete-turn resumes in
  // the common case), but never further back than one extra limit's worth.
  // The unbounded scan exploded whenever the final turn held thousands of
  // tool events — the "tail" slice then covered nearly the whole log and
  // every session switch replayed it. Past the floor the cap wins over
  // completeness: a mid-turn slice is honest, an unbounded payload is a
  // freeze.
  const cap = events.length - limit;
  const floor = Math.max(1, cap - limit);
  let start = cap;
  for (let i = cap; i >= floor; i--) {
    const e = events[i]!;
    if (e.type === "message" && e.role === "user") {
      start = i;
      break;
    }
  }
  return {
    events: offloadHistoryEventsMedia(events.slice(start)),
    historyTruncated: true,
    historyBefore: start,
  };
}

/** Older page ending at `before` (exclusive), same boundary preference. */
export function sliceHistoryBefore(events: Event[], before: number, limit: number = DEFAULT_RESUME_HISTORY_LIMIT): SessionHistoryResult {
  const end = Math.max(0, Math.min(Math.floor(before), events.length));
  if (end === 0) return { events: [], historyTruncated: false };
  const cap = !Number.isFinite(limit) || limit <= 0 ? end : Math.floor(limit);
  let start = Math.max(0, end - cap);
  // Same hard floor as the resume tail: walk back to the user message that
  // opened the straddled turn, but never more than one extra page. An
  // unbounded scan on a huge turn would freeze scroll-up the same way an
  // unbounded resume slice froze session switches.
  const floor = cap >= end ? 0 : Math.max(0, start - cap);
  for (let i = start; i >= floor; i--) {
    const e = events[i]!;
    if (e.type === "message" && e.role === "user") {
      start = i;
      break;
    }
  }
  return {
    events: offloadHistoryEventsMedia(events.slice(start, end)),
    historyTruncated: start > 0,
    ...(start > 0 ? { historyBefore: start } : {}),
  };
}

/** Merge an explicit client permission mode into config; absent leaves the
 * config/default mode in charge without overwriting other keys. */
export function mergePermissionMode(config: CodepilotConfig | undefined, mode: PermissionMode | undefined): CodepilotConfig {
  return mode === undefined ? { ...(config ?? {}) } : { ...(config ?? {}), permissionMode: mode };
}

/** Merge a per-call `agentMode` override into the effective config. */
export function mergeAgentMode(config: CodepilotConfig, mode: AgentMode | undefined): CodepilotConfig {
  if (!mode) return config;
  return { ...config, agentMode: mode };
}

/**
 * Enforce that a remote grant may only touch sessions in its granted
 * workspaces. No-op for the local (ungranted) connection. Throws if the
 * session's on-disk cwd is outside the grant's cwds.
 */
export async function assertSessionInGrantScope(ctx: ServerContext, sessionId: string): Promise<void> {
  const grant = ctx.remoteGrant;
  if (!grant) return;
  if (grant.sessionId && grant.sessionId !== sessionId) {
    throw new RpcError(ErrorCode.InvalidRequest, "remote grant does not authorize this session");
  }
  const live = liveSessions.get(sessionId)?.session ?? ctx.sessions.get(sessionId);
  if (live) {
    assertSessionCwdInGrantScope(ctx, live);
    return;
  }
  const cwd = await loadCwdFromDisk(sessionId);
  if (!cwd || !grantAllowedCwds(grant).has(normalizeCwd(cwd))) {
    throw new RpcError(ErrorCode.InvalidRequest, "remote grant does not authorize this workspace");
  }
}

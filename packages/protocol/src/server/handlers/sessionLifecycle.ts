/**
 * Session lifecycle handlers: new/resume/reload/list/history/ledger and pin/archive
 * rename/delete. Split from handlers/session.ts.
 */

import {
  buildToolInvocationLedger,
  deleteSession as coreDeleteSession,
  listSessions as coreListSessions,
  listSessionsPage as coreListSessionsPage,
  renameSession as coreRenameSession,
  searchSessionsPage as coreSearchSessionsPage,
  setSessionArchived as coreSetSessionArchived,
  setSessionPinned as coreSetSessionPinned,
  createSession,
  type Event,
  exportSession,
  liveSessionLockOwner,
  loadCwdFromDisk,
  normalizeCwd,
  type RichSessionSummary,
  type Session,
  SessionLockedError,
} from "@codepilot/core";
import { touchedFilesFromEvents } from "@codepilot/filechange/touchedFiles.js";
import { ErrorCode, RpcError } from "../../rpc.js";
import { assertCwdInGrantScope, assertInitialized, grantAllowedCwds, requireSession, type ServerContext } from "../context.js";
import { getHistoryMedia } from "../historyMedia.js";
import {
  liveSessionRunning,
  liveSessions,
  recordPendingGoal,
  registerSession,
  replayPrompts,
  requestPermissionFromClient,
  requestQuestionFromClient,
  sessionCursor,
} from "../liveSessions.js";
import { loadConfigSafe } from "../loadConfigSafe.js";
import { makeMcpOpenAuthUrl } from "../mcpOpenAuth.js";
import {
  DEFAULT_RESUME_HISTORY_LIMIT,
  type EventParams,
  type SessionHistoryParams,
  type SessionHistoryResult,
  type SessionInvocationLedgerParams,
  type SessionInvocationLedgerResult,
  type SessionListParams,
  type SessionListResult,
  type SessionMediaParams,
  type SessionMediaResult,
  type SessionNewParams,
  type SessionResumeParams,
  type SessionResumeResult,
  type SessionSearchParams,
} from "../wireTypes.js";
import {
  assertSessionInGrantScope,
  liveSessionOrThrow,
  makeDiagnosticsProvider,
  mergeAgentMode,
  mergePermissionMode,
  sliceHistoryBefore,
  sliceHistoryTail,
} from "./sessionHandlerShared.js";

/** Mid-session reload of file-backed resources — skills, custom agents and
 * MCP servers reconcile against the freshly read config. Refused while busy. */
export async function handleSessionReload(ctx: ServerContext, params: { sessionId: string }): Promise<unknown> {
  const session = liveSessionOrThrow(ctx, params.sessionId);
  return session.lifecycle.reload();
}

export async function handleSessionNew(ctx: ServerContext, params: SessionNewParams): Promise<{ sessionId: string; instanceId: string; currentSeq: number }> {
  assertInitialized(ctx);
  if (ctx.remoteGrant?.sessionId) {
    throw new RpcError(ErrorCode.InvalidRequest, "Remote grant is bound to a specific session");
  }
  const cwd = params?.cwd ?? ctx.defaultCwd;
  // A remote grant may only create a session in an authorized workspace.
  assertCwdInGrantScope(ctx, params?.cwd);
  const config = await loadConfigSafe(cwd, {
    profile: ctx.configProfile,
    patch: ctx.configPatch,
  });
  const effectiveConfig = mergeAgentMode(mergePermissionMode(config, ctx.defaultPermissionMode), params?.agentMode);
  const session = await createSession({
    cwd,
    config: effectiveConfig,
    // Only pin when the client passes a model: a `config.model` fallback here
    // bypasses createSession's sticky resolution, so "New session" would snap
    // back to the configured default instead of the model just used.
    ...(params?.model ? { model: params.model } : {}),
    systemPromptExtra: params?.systemPromptExtra,
    agentMode: params?.agentMode ?? effectiveConfig.agentMode,
    ...(ctx.lockIdentity ? { lockIdentity: ctx.lockIdentity } : {}),
    onPermissionRequest: (req) => requestPermissionFromClient(ctx, session, req),
    onAskUser: (req) => requestQuestionFromClient(ctx, session, req),
    onGoalRequest: (req) => recordPendingGoal(ctx, session.id, req),
    onMcpOpenAuthUrl: makeMcpOpenAuthUrl(ctx),
    diagnosticsProvider: makeDiagnosticsProvider(ctx, () => session),
  });
  return registerSession(ctx, session);
}

function stripOwnerToken(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    parsed.searchParams.delete("token");
    const out = parsed.toString();
    return out.endsWith("?") ? out.slice(0, -1) : out;
  } catch {
    return url.replace(/([?&])token=[^&]*&?/g, "").replace(/[?&]$/, "") || undefined;
  }
}

async function enrichLockedOwner(ctx: ServerContext, owner: SessionLockedError["owner"]): Promise<SessionLockedError["owner"]> {
  const safeUrl = stripOwnerToken(owner.url);
  const base: SessionLockedError["owner"] = {
    pid: owner.pid,
    acquiredAt: owner.acquiredAt,
    ...(owner.host ? { host: owner.host } : {}),
    ...(safeUrl ? { url: safeUrl } : {}),
  };
  // A scoped remote client must not receive local daemon attach credentials.
  if (ctx.remoteGrant) {
    const { url: _url, token: _token, ...redacted } = base;
    return redacted;
  }
  try {
    const { readLiveServeInfo } = await import("../../serveInfo.js");
    const live = await readLiveServeInfo();
    if (live && live.pid === owner.pid) {
      return {
        ...base,
        url: stripOwnerToken(live.url) ?? base.url,
        ...(live.token ? { token: live.token } : {}),
      };
    }
  } catch {
    /* best-effort */
  }
  return base;
}

function resumeHistoryPayload(session: Session, params: SessionResumeParams, extra: { readOnly?: boolean | undefined } = {}): SessionResumeResult {
  const full = session.history.getHistory();
  const limit = params.historyLimit === undefined ? DEFAULT_RESUME_HISTORY_LIMIT : params.historyLimit;
  const sliced = sliceHistoryTail(full, limit);
  const cursor = sessionCursor(session.id);
  return {
    sessionId: session.id,
    events: sliced.events,
    ...(cursor ? { instanceId: cursor.instanceId, currentSeq: cursor.currentSeq } : {}),
    // The authoritative cumulative usage across the WHOLE session, computed
    // here where the full event list is already in memory. The replay tail is
    // only a slice, and older chunks arrive lazily on scroll — without this
    // total the client's footer materializes gradually as the user scrolls
    // up, reading as a number that never settles.
    usageTotal: sumUsageEvents(full),
    filesTouched: touchedFilesFromEvents(full, session.cwd) as SessionResumeResult["filesTouched"],
    ...(sliced.historyTruncated ? { historyTruncated: true, historyBefore: sliced.historyBefore } : {}),
    ...(extra.readOnly ? { readOnly: true } : {}),
  };
}

/** Sum every `usage` event in the session the same way clients accumulate
 * them lane-wise — identical semantics, computed once over the full stream. */
function sumUsageEvents(events: Event[]): import("@codepilot/contracts").UsageInfo {
  const total: import("@codepilot/contracts").UsageInfo = {
    input: 0,
    output: 0,
  };
  for (const event of events) {
    if (event.type !== "usage") continue;
    const u = event.usage;
    total.input += u.input;
    total.output += u.output;
    if (u.cacheRead !== undefined) total.cacheRead = (total.cacheRead ?? 0) + u.cacheRead;
    if (u.cacheWrite !== undefined) total.cacheWrite = (total.cacheWrite ?? 0) + u.cacheWrite;
    if (u.costUSD !== undefined) total.costUSD = (total.costUSD ?? 0) + u.costUSD;
  }
  return total;
}

export async function handleSessionResume(ctx: ServerContext, params: SessionResumeParams): Promise<SessionResumeResult> {
  assertInitialized(ctx);
  if (!params?.sessionId) {
    throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  }
  // A scoped QR remote grant may only resume sessions in its granted
  // workspaces — otherwise hiding a session from session/list is cosmetic: a
  // phone could still resume any id and read its full history. Resolve the
  // session's cwd from disk and reject out-of-scope ids. The local connection
  // (no grant) is unaffected.
  await assertSessionInGrantScope(ctx, params.sessionId);
  // Reuse a process-wide live instance if present — creating a fresh one from
  // disk would hand back a frozen snapshot. We look at the PROCESS-WIDE
  // registry, not just this connection's.
  const existing = liveSessions.get(params.sessionId)?.session ?? ctx.sessions.get(params.sessionId);
  if (existing) {
    registerSession(ctx, existing);
    // After the resume response, so the client has the session open first.
    setImmediate(() => {
      replayPrompts(ctx, existing.id);
      forwardPendingFollowUps(ctx, existing);
      forwardInterruptedRecovery(ctx, existing);
    });
    return resumeHistoryPayload(existing, params);
  }
  const storedCwd = await loadCwdFromDisk(params.sessionId);
  const cwd = storedCwd && storedCwd !== "(unknown)" ? storedCwd : ctx.defaultCwd;
  const config = await loadConfigSafe(cwd, {
    profile: ctx.configProfile,
    patch: ctx.configPatch,
  });
  const effectiveConfig = mergePermissionMode(config, ctx.defaultPermissionMode);
  let session: Session;
  try {
    session = await createSession({
      cwd,
      config: effectiveConfig,
      sessionId: params.sessionId,
      ...(params.readOnly ? { readOnly: true } : {}),
      ...(ctx.lockIdentity ? { lockIdentity: ctx.lockIdentity } : {}),
      deferMachinery: true,
      onPermissionRequest: (req) => requestPermissionFromClient(ctx, session, req),
      onAskUser: (req) => requestQuestionFromClient(ctx, session, req),
      onGoalRequest: (req) => recordPendingGoal(ctx, session.id, req),
      onMcpOpenAuthUrl: makeMcpOpenAuthUrl(ctx),
      diagnosticsProvider: makeDiagnosticsProvider(ctx, () => session),
    });
  } catch (err) {
    // Another live process holds the write lease. Surface the owner's attach
    // info so the client can attach to the holding daemon as a subscriber or
    // re-open read-only (session/resume with readOnly:true). Enrich a lock
    // missing url/token from live serve.json when the pid matches.
    if (err instanceof SessionLockedError) {
      const owner = await enrichLockedOwner(ctx, err.owner);
      throw new RpcError(ErrorCode.SessionLocked, owner.url ? `session ${err.sessionId} is owned by pid ${owner.pid} (daemon ${owner.url})` : err.message, {
        sessionId: err.sessionId,
        owner,
      });
    }
    throw err;
  }
  registerSession(ctx, session);
  // A session loaded from disk may have been sealed from a crash-interrupted
  // run during init (reconcileStaleStatus) — before this client could subscribe.
  // Forward the recovery advisory and any persisted follow-up queue now that
  // the client is attached.
  setImmediate(() => {
    forwardPendingFollowUps(ctx, session);
    forwardInterruptedRecovery(ctx, session);
  });
  return resumeHistoryPayload(session, params, {
    ...(params.readOnly ? { readOnly: true } : {}),
  });
}

export async function handleSessionInvocationLedger(ctx: ServerContext, params: SessionInvocationLedgerParams): Promise<SessionInvocationLedgerResult> {
  assertInitialized(ctx);
  if (!params?.sessionId) {
    throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  }
  await assertSessionInGrantScope(ctx, params.sessionId);
  const live = ctx.sessions.get(params.sessionId);
  if (live) return { entries: await live.introspection.getToolInvocationLedger() };
  // Cold sessions are readable without taking the single-writer lease. The
  // ledger is a derived view, so rebuild it from the authoritative JSONL rather
  // than forcing a thin client to resume the session first.
  const exported = await exportSession(params.sessionId, "jsonl");
  const events = exported
    .split("\n")
    .map((line) => {
      try {
        return JSON.parse(line) as unknown;
      } catch {
        return undefined;
      }
    })
    .filter((e): e is Event => !!e && typeof e === "object" && typeof (e as { type?: unknown | undefined }).type === "string");
  return { entries: buildToolInvocationLedger(events) };
}

export function parseExportedEvents(body: string): Event[] {
  return body
    .split("\n")
    .map((line) => {
      try {
        return JSON.parse(line) as unknown;
      } catch {
        return undefined;
      }
    })
    .filter((e): e is Event => !!e && typeof e === "object" && typeof (e as { type?: unknown | undefined }).type === "string");
}

export async function handleSessionHistory(ctx: ServerContext, params: SessionHistoryParams): Promise<SessionHistoryResult> {
  assertInitialized(ctx);
  if (!params?.sessionId) {
    throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  }
  if (typeof params.before !== "number" || !Number.isFinite(params.before) || params.before < 0) {
    throw new RpcError(ErrorCode.InvalidParams, "before must be a non-negative number");
  }
  await assertSessionInGrantScope(ctx, params.sessionId);
  const session = requireSession(ctx, params.sessionId);
  const limit = params.limit === undefined ? DEFAULT_RESUME_HISTORY_LIMIT : params.limit;
  return sliceHistoryBefore(session.history.getHistory(), params.before, limit);
}

/** Fetch one offloaded history attachment by content id. Access requires the
 * same session grant scope as resume/history. */
export async function handleSessionMedia(ctx: ServerContext, params: SessionMediaParams): Promise<SessionMediaResult> {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  await assertSessionInGrantScope(ctx, params.sessionId);
  requireSession(ctx, params.sessionId);
  const media = getHistoryMedia(params.mediaId);
  if (!media) throw new RpcError(ErrorCode.InvalidParams, "media not found");
  return media;
}

/** Replay queued follow-up prompts to a resuming client. Follow-up events are
 * live notifications rather than persisted transcript records, so switching
 * sessions clears client state unless the current queue is re-sent on resume. */
function forwardPendingFollowUps(ctx: ServerContext, session: Session): void {
  if (typeof session.followups.listFollowUps !== "function") return;
  const items = session.followups.listFollowUps();
  if (items.length === 0) return;
  void ctx.peer
    .notify<EventParams>("event", {
      sessionId: session.id,
      event: { type: "followup", action: "queued", items },
    })
    .catch(() => {});
}

/** Push the one-shot crash-recovery advisory to the resuming client, if the
 * session was sealed from an interrupted run when it loaded. The in-session
 * `interrupted_run` event fires during init before any client subscribes, so
 * we re-derive it from the session and deliver it as an `"event"` here. */
function forwardInterruptedRecovery(ctx: ServerContext, session: Session): void {
  // Guard: some session-like objects (test doubles) may not implement this.
  if (typeof session.lifecycle.getInterruptedRecovery !== "function") return;
  const recovery = session.lifecycle.getInterruptedRecovery();
  if (!recovery) return;
  void ctx.peer
    .notify<EventParams>("event", {
      sessionId: session.id,
      event: { type: "interrupted_run", ...recovery },
    })
    .catch(() => {});
}

export async function handleSessionList(ctx: ServerContext, params?: SessionListParams): Promise<SessionListResult> {
  assertInitialized(ctx);
  if (params?.cwd !== undefined) assertCwdInGrantScope(ctx, params.cwd);
  const cwd = params && typeof params.cwd === "string" && params.cwd.length > 0 ? params.cwd : undefined;
  if (params?.limit !== undefined || params?.cursor) {
    const page = await coreListSessionsPage({
      ...(cwd ? { cwd } : {}),
      ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
      ...(typeof params.cursor === "string" ? { cursor: params.cursor } : {}),
      fresh: false,
    });
    return {
      sessions: scopeAndEnrichSessions(ctx, page.sessions),
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }
  const sessions = await coreListSessions(cwd, { fresh: false });
  return { sessions: scopeAndEnrichSessions(ctx, sessions) };
}

/** Enrich summaries with the live writer pid (if any) so a UI can mark a
 * session as actively owned by a process — and, critically, scope the set to
 * the workspaces a QR remote grant authorizes. Without the grant filter a
 * phone paired for 2 workspaces would see EVERY session on the daemon (the
 * client never passes a cwd), a cross-workspace leak. The local (ungranted)
 * connection is unaffected. Every RPC that hands session summaries to the
 * client must funnel through here. */
const LOCK_OWNER_CACHE_MS = 5_000;
const lockOwnerCache = new Map<string, { at: number; owner: ReturnType<typeof liveSessionLockOwner> }>();

/** Lock ownership for cold sessions changes rarely; avoid a kernel lock probe
 * per session on every list. In-process sessions always probe fresh so local
 * acquire/release is reflected immediately. */
function cachedLiveSessionLockOwner(id: string): ReturnType<typeof liveSessionLockOwner> {
  const now = Date.now();
  const hit = lockOwnerCache.get(id);
  if (!liveSessions.has(id) && hit && hit.owner?.pid !== process.pid && now - hit.at < LOCK_OWNER_CACHE_MS) {
    return hit.owner;
  }
  const owner = liveSessionLockOwner(id);
  lockOwnerCache.set(id, { at: now, owner });
  if (lockOwnerCache.size > 2048) {
    const oldest = lockOwnerCache.keys().next().value;
    if (oldest !== undefined) lockOwnerCache.delete(oldest);
  }
  return owner;
}

function scopeAndEnrichSessions(ctx: ServerContext, sessions: RichSessionSummary[]): RichSessionSummary[] {
  const enrich = (s: RichSessionSummary): RichSessionSummary => {
    const owner = cachedLiveSessionLockOwner(s.id);
    return {
      ...s,
      ...(owner ? { liveWriterPid: owner.pid } : {}),
      ...(liveSessionRunning(s.id) ? { running: true } : {}),
    };
  };
  const grant = ctx.remoteGrant;
  if (grant) {
    const allowed = grantAllowedCwds(grant);
    return sessions.filter((s) => (!grant.sessionId || s.id === grant.sessionId) && s.cwd && allowed.has(normalizeCwd(s.cwd))).map(enrich);
  }
  return sessions.map(enrich);
}

/** Full-text session search over the derived index (title/cwd/first-message
 * metadata plus the FTS5-trigram message-body corpus, with a fail-soft scan
 * fallback inside core). Results go through the same grant scoping and
 * live-writer enrichment as the plain list. */
export async function handleSessionSearch(ctx: ServerContext, params: SessionSearchParams): Promise<SessionListResult> {
  assertInitialized(ctx);
  if (params.cwd !== undefined) assertCwdInGrantScope(ctx, params.cwd);
  const page = await coreSearchSessionsPage(params.query, {
    ...(typeof params.cwd === "string" && params.cwd.length > 0 ? { cwd: params.cwd } : {}),
    ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
    ...(typeof params.cursor === "string" ? { cursor: params.cursor } : {}),
    fresh: false,
  });
  return {
    sessions: scopeAndEnrichSessions(ctx, page.sessions),
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
  };
}

export async function handleSessionPin(ctx: ServerContext, params: { sessionId: string; pinned: boolean }): Promise<{ ok: true }> {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  await assertSessionInGrantScope(ctx, params.sessionId);
  // Pin is one-per-workspace; core clears other pins sharing the cwd.
  await coreSetSessionPinned(params.sessionId, params.pinned === true);
  return { ok: true };
}

export async function handleSessionArchive(ctx: ServerContext, params: { sessionId: string; archived: boolean }): Promise<{ ok: true }> {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  await assertSessionInGrantScope(ctx, params.sessionId);
  await coreSetSessionArchived(params.sessionId, params.archived === true);
  return { ok: true };
}

export async function handleSessionRename(ctx: ServerContext, params: { sessionId: string; name: string }): Promise<{ ok: true }> {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  await assertSessionInGrantScope(ctx, params.sessionId);
  await coreRenameSession(params.sessionId, params.name ?? "");
  return { ok: true };
}

export async function handleSessionDelete(ctx: ServerContext, params: { sessionId: string }): Promise<{ ok: true }> {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  await assertSessionInGrantScope(ctx, params.sessionId);
  // Refuse to delete a session this server currently has live: its writer
  // would keep appending to (and recreating) the removed transcript.
  if (ctx.sessions.has(params.sessionId)) {
    throw new RpcError(ErrorCode.InvalidRequest, "cannot delete a live session");
  }
  await coreDeleteSession(params.sessionId);
  return { ok: true };
}

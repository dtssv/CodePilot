import { randomUUID } from "node:crypto";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";
import type { Event } from "@codepilot/contracts/events.js";
import type {
  PermissionRequest as CorePermissionRequest,
  QuestionRequest as CoreQuestionRequest,
  PermissionDecision,
  PermissionMode,
  PermissionResolution,
  QuestionAnswers,
  Session,
} from "@codepilot/core";
import { GoalLoopDriver, type GoalState, reconstructGoalState } from "@codepilot/core";
import { clientAcceptsPrompts } from "../rpc.js";
import type { ServerContext } from "./context.js";
import type { EventParams, PermissionRequestParams, PromptResolvedParams, QuestionRequestParams, UsageParams } from "./wireTypes.js";

/** A reverse request shown on every client following the session; the first
 * answer wins and the others are told to dismiss it. */
type PendingPrompt =
  | {
      kind: "permission";
      params: PermissionRequestParams;
      settle: (d: PermissionResolution) => void;
      declined: Set<ServerContext>;
    }
  | {
      kind: "question";
      params: QuestionRequestParams;
      settle: (a: QuestionAnswers) => void;
      declined: Set<ServerContext>;
    };

/**
 * Process-wide registry of LIVE sessions, shared across connections with a
 * refcount. A busy run survives the last UI closing; idle sessions are
 * disposed when the last holder leaves (or `shutdown` force-disposes).
 */
export interface LiveSession {
  session: Session;
  /** Connections currently holding this session (refcount = size). May be empty
   * while a background run continues after the last client disconnected. */
  holders: Set<ServerContext>;
  /** Permission / question requests awaiting an answer from ANY holder. */
  prompts: Map<string, PendingPrompt>;
  /** Identity of this live registration. A daemon restart or reap mints a new
   * id, so a client cursor from the previous instance cannot silently resume
   * against a recycled seq space. */
  instanceId: string;
  /** Monotonic per-session event cursor, assigned at the shared relay. Every
   * follower sees the same numbering, so a reconnecting client can present its
   * last seen seq and receive exactly what it missed. */
  seq: number;
  /** Bounded replay backlog of `{seq, event}` for reconnect catch-up. When a
   * client's cursor falls off the back the only correct answer is a reset —
   * silent gaps would corrupt client state worse than a refetch. */
  backlog: Array<{ seq: number; event: import("@codepilot/core").Event }>;
  /** Unsubscribe of the single shared relay subscription, when started. */
  relay?: (() => void) | undefined;
  /** Registered by the daemon itself with zero holders (unattended crash
   * auto-resume). While the flag is set and no holder is attached, reaching
   * idle disposes the session — nothing else reaps a holder-less entry. */
  unattended?: boolean | undefined;
}

export const liveSessions = new Map<string, LiveSession>();

/** Recently resolved prompt ids so a second approval from another client or
 * notification is acknowledged as an idempotent no-op instead of an error. */
const settledPromptIds = new Map<string, number>();
const SETTLED_PROMPT_CAP = 512;

function rememberSettledPrompt(requestId: string): void {
  settledPromptIds.delete(requestId);
  settledPromptIds.set(requestId, Date.now());
  if (settledPromptIds.size > SETTLED_PROMPT_CAP) {
    const oldest = settledPromptIds.keys().next().value;
    if (oldest !== undefined) settledPromptIds.delete(oldest);
  }
}

export function wasPromptSettled(requestId: string): boolean {
  return settledPromptIds.has(requestId);
}

/** Process/daemon-lifetime goal-loop supervisor. Goals outlive individual
 * client connections: disconnecting releases a session holder but never the
 * driver's pending objective or active-loop guard. */
const goalDriver: GoalLoopDriver = new GoalLoopDriver({
  onError: (sessionId, message) => {
    const live = liveSessions.get(sessionId);
    if (!live) return;
    const event = withRecoveryHint({
      type: "error",
      message,
      recoverable: false,
    }) as Event;
    try {
      live.session.notify(event);
    } catch {
      /* ignore */
    }
    maybeReapUnattendedAfterGoal(sessionId);
  },
  onComplete: (sessionId) => {
    maybeReapUnattendedAfterGoal(sessionId);
  },
});

export function getGoalDriver(): GoalLoopDriver {
  return goalDriver;
}

function isBusySession(session: Session): boolean {
  try {
    return typeof session.turns.isBusy === "function" && session.turns.isBusy();
  } catch {
    return false;
  }
}

/** Whether a live session currently has an executing turn or pending prompt. */
export function liveSessionRunning(sessionId: string): boolean {
  const live = liveSessions.get(sessionId);
  if (!live) return false;
  return live.prompts.size > 0 || isBusySession(live.session);
}

/** True while this session has goal work in flight or queued. */
function hasGoalWork(sessionId: string): boolean {
  return goalDriver.isActive(sessionId) || goalDriver.hasPending(sessionId);
}

/** Record that `ctx` now holds `session` (idempotent per connection). */
function retainSession(ctx: ServerContext, session: Session): void {
  ctx.sessions.set(session.id, session);
  const live = liveSessions.get(session.id);
  if (live) live.holders.add(ctx);
  else
    liveSessions.set(session.id, {
      session,
      holders: new Set([ctx]),
      prompts: new Map(),
      instanceId: randomUUID(),
      seq: 0,
      backlog: [],
    });
}

/** Release `sessionId` for this connection. When no holders remain: keep a busy
 * session alive for reconnect (unless `force`), otherwise fail-closed pending
 * prompts and dispose. */
export async function releaseSession(ctx: ServerContext, sessionId: string, opts: { force?: boolean | undefined } = {}): Promise<void> {
  if (!ctx.sessions.delete(sessionId)) return; // this connection didn't hold it
  const unsub = ctx.sessionSubs.get(sessionId);
  if (unsub) {
    try {
      unsub();
    } catch {
      /* ignore */
    }
    ctx.sessionSubs.delete(sessionId);
  }
  const live = liveSessions.get(sessionId);
  if (!live) return;
  live.holders.delete(ctx);
  if (live.holders.size === 0) {
    // Browser refresh / tab close: detach UI but let an in-flight prompt or
    // active/pending goal keep running. Pending permission/question prompts
    // stay queued for replay on the next resume. Explicit shutdown passes force
    // to tear everything down.
    if (!opts.force && (isBusySession(live.session) || hasGoalWork(sessionId))) {
      return;
    }
    goalDriver.discard(sessionId);
    for (const p of Array.from(live.prompts.values())) failClosed(live, p, ctx.defaultPermissionMode);
    liveSessions.delete(sessionId);
    if (live.relay) {
      try {
        live.relay();
      } catch {
        /* ignore */
      }
      live.relay = undefined;
    }
    try {
      await live.session.lifecycle.dispose();
    } catch {
      /* ignore */
    }
  } else {
    // Another client may still answer; only give up if every remaining
    // holder has already declined.
    for (const p of Array.from(live.prompts.values())) {
      if ([...live.holders].every((h) => p.declined.has(h))) failClosed(live, p, ctx.defaultPermissionMode);
    }
  }
}

function failClosed(live: LiveSession, p: PendingPrompt, mode: PermissionMode | undefined): void {
  if (p.kind === "permission") settlePrompt(live, p.params.requestId, defaultDecision(mode), null);
  else settlePrompt(live, p.params.requestId, {}, null);
}

/** Resolve a pending prompt once and tell every other holder to dismiss it. */
export function settlePrompt(live: LiveSession, requestId: string, value: PermissionResolution | QuestionAnswers, from: ServerContext | null): boolean {
  const p = live.prompts.get(requestId);
  if (!p) return false;
  live.prompts.delete(requestId);
  rememberSettledPrompt(requestId);
  if (p.kind === "permission") p.settle(value as PermissionResolution);
  else p.settle(value as QuestionAnswers);
  const method = p.kind === "permission" ? "permission/resolved" : "question/resolved";
  for (const h of live.holders) {
    if (h === from) continue;
    void h.peer
      .notify<PromptResolvedParams>(method, {
        sessionId: live.session.id,
        requestId,
      })
      .catch(() => {});
  }
  return true;
}

/** Send a pending prompt to one holder. Clients answer either inline (the
 * reverse request's result carries `decision` / `answers`, as the CLI
 * does) or later via `permission/respond` / `question/respond` (web). */
function sendPrompt(live: LiveSession, p: PendingPrompt, holder: ServerContext): void {
  const method = p.kind === "permission" ? "permission/request" : "question/request";
  void holder.peer
    .request<
      typeof p.params,
      | {
          decision?: PermissionDecision | undefined;
          feedback?: string | undefined;
          answers?: QuestionAnswers | undefined;
        }
      | undefined
    >(method, p.params)
    .then((res) => {
      if (p.kind === "permission" && res?.decision) {
        settlePrompt(live, p.params.requestId, toResolution(res.decision, res.feedback), holder);
      } else if (p.kind === "question" && res?.answers) {
        settlePrompt(live, p.params.requestId, res.answers, holder);
      }
    })
    .catch(() => {
      p.declined.add(holder);
      if (live.prompts.has(p.params.requestId) && [...live.holders].every((h) => p.declined.has(h))) {
        failClosed(live, p, holder.defaultPermissionMode);
      }
    });
}

/** Replay still-pending prompts to a connection that just attached. */
export function replayPrompts(ctx: ServerContext, sessionId: string): void {
  const live = liveSessions.get(sessionId);
  if (!live) return;
  for (const p of live.prompts.values()) sendPrompt(live, p, ctx);
}

/**
 * Record a model-requested goal loop (from the `goal` tool) as pending. Not
 * started here — waits for the triggering turn to settle, then
 * `maybeStartGoalLoop` takes over.
 */
export function recordPendingGoal(
  _ctx: ServerContext | undefined,
  sessionId: string,
  req: { objective: string; maxRounds?: number | undefined; reason?: string | undefined; goalId?: string | undefined },
): boolean {
  return goalDriver.record(sessionId, req);
}

/** Queue a goal on a live session: start now when idle, else run at the next
 * idle status (same path as the `goal` tool). */
export function queueSessionGoal(
  _ctx: ServerContext,
  session: Session,
  req: { objective: string; maxRounds?: number | undefined },
): { accepted: true; running: boolean } {
  return goalDriver.queue(session, req);
}

/**
 * On a turn settling idle: if this session has a pending goal and no loop is
 * driving, consume it and start `driveGoalRounds`. The process-wide driver
 * guards against re-entry (one loop per session).
 */
function maybeStartGoalLoop(session: Session): void {
  goalDriver.maybeStart(session);
}

/** Backlog cap per live session. A turn emits tens of events; 2000 covers even
 * a long disconnect mid-turn without unbounded memory per idle-live session. */
const EVENT_BACKLOG_CAP = 2000;

/** One shared relay subscription per live session: cursor numbering, bounded
 * backlog, wire-prompt retirement, fan-out to every current holder. `onIdle`
 * runs on each terminal idle status — connection-registered sessions drive
 * pending goal rounds there; unattended registrations reap themselves. */
function attachSharedRelay(session: Session, onIdle?: (entry: LiveSession) => void): { unsubscribe: () => void } {
  // Numbering events at this single point is what makes the reconnect cursor
  // meaningful: a per-connection counter could never align with what another
  // connection (or a reconnection of the same client) has seen.
  const live = liveSessions.get(session.id);
  if (live?.relay) return { unsubscribe: live.relay };

  // `subscribe` replays the history synchronously before returning. Clients
  // get that history in the `session/new` / `session/resume` result, so only
  // stream what happens from now on — replaying it here as well delivered
  // every earlier event twice.
  let replaying = true;
  const unsubscribe = session.subscribe((e) => {
    if (replaying) return;
    const entry = liveSessions.get(session.id);
    if (!entry) return;
    entry.seq += 1;
    const seq = entry.seq;
    entry.backlog.push({ seq, event: e });
    if (entry.backlog.length > EVENT_BACKLOG_CAP) {
      entry.backlog.splice(0, entry.backlog.length - EVENT_BACKLOG_CAP);
    }
    // A prompt can be settled inside the session without a holder answer —
    // notably when one Always grant unlocks another in-flight waiter, or when
    // abort wins the permission race. The durable decision carries the core
    // prompt id; retire the corresponding wire prompt so it is neither
    // replayed nor left answerable after its invocation no longer waits.
    if (e.type === "permission_decision" && e.requestId) {
      settlePrompt(entry, `${session.id}#${e.requestId}`, e.decision === "allow" ? "allow" : "deny", null);
    }
    // Fan out to every current holder. Fire-and-forget; the peer logs failures.
    for (const holder of entry.holders) {
      void holder.peer
        .notify<EventParams>("event", {
          sessionId: session.id,
          event: e,
          seq,
          instanceId: entry.instanceId,
        })
        .catch(() => {});
      if (e.type === "usage") {
        void holder.peer
          .notify<UsageParams>("session/usage", {
            sessionId: session.id,
            usage: e.usage,
          })
          .catch(() => {});
      }
    }
    if (e.type === "status" && e.status === "idle") {
      onIdle?.(entry);
    }
  });
  replaying = false;
  if (live) live.relay = unsubscribe;
  return { unsubscribe };
}

function attachSessionEvents(_ctx: ServerContext, session: Session): { unsubscribe: () => void } {
  // When a turn settles (idle) and the model requested a goal loop this
  // session (via the `goal` tool), take over driving rounds now. We wait for the
  // triggering turn to finish: goal rounds explicitly use next-turn queue
  // admission, so driving here lets the loop's own prompts run cleanly.
  return attachSharedRelay(session, () => maybeStartGoalLoop(session));
}

/**
 * Register a session owned by the daemon itself rather than any connection —
 * the unattended crash auto-resume host. The entry starts holder-less, which
 * the refcounting already tolerates (a busy run outliving its last client is
 * the same shape); attaching clients later reuse it through the normal
 * process-wide lookup, which is what keeps the session single-copy. With no
 * connection there is nobody to answer escalations, so none are wired — the
 * core fail-closed default turns any stray ask into a deny, matching the
 * unattended approval semantics the gate admitted the session under.
 *
 * Reaping: once the run settles idle and still nobody holds the session, it
 * is disposed and dropped from the registry — a transcript on disk is the
 * correct rest state, and a later open reloads it like any closed session.
 */
/** Remove a holder-less daemon-owned entry and dispose its session. The
 * unattended reaping primitive: caller decides the trigger (terminal idle,
 * or a continuation that never started). */
function reapUnattendedEntry(sessionId: string, entry: LiveSession): void {
  if (!entry.unattended || entry.holders.size > 0) return;
  if (!liveSessions.delete(sessionId)) return;
  if (entry.relay) {
    try {
      entry.relay();
    } catch {
      /* ignore */
    }
    entry.relay = undefined;
  }
  void entry.session.lifecycle.dispose().catch(() => {});
}

export function registerUnattendedSession(session: Session): void {
  if (liveSessions.has(session.id)) return;
  liveSessions.set(session.id, {
    session,
    holders: new Set(),
    prompts: new Map(),
    instanceId: randomUUID(),
    seq: 0,
    backlog: [],
    unattended: true,
  });
  attachSharedRelay(session, (entry) => {
    maybeStartGoalLoop(entry.session);
    if (hasGoalWork(entry.session.id)) return;
    reapUnattendedEntry(entry.session.id, entry);
  });
}

/**
 * Drop a holder-less unattended registration whose continuation never started
 * (admission failure or a noop resume): no turn means no terminal idle event,
 * so the relay's own reaping never fires. No-op when the entry is missing,
 * held by a client, or not daemon-owned — those shapes all have their own
 * lifecycle owner.
 */
export function dropUnattendedSession(sessionId: string): void {
  const entry = liveSessions.get(sessionId);
  if (!entry) return;
  reapUnattendedEntry(sessionId, entry);
}

function maybeReapUnattendedAfterGoal(sessionId: string): void {
  const entry = liveSessions.get(sessionId);
  if (!entry || !entry.unattended || entry.holders.size > 0) return;
  if (hasGoalWork(sessionId) || isBusySession(entry.session)) return;
  reapUnattendedEntry(sessionId, entry);
}

/** Resume an unfinished goal recorded in the session's persisted events under
 * its original goal id and counters. Returns the reconstructed state when the
 * driver accepted it, undefined otherwise. */
export function resumePersistedGoal(session: Session, state?: GoalState): GoalState | undefined {
  const resolved = state ?? reconstructGoalState(session.history.getEvents());
  if (!resolved || resolved.status !== "running" || !resolved.objective) return undefined;
  if (hasGoalWork(session.id)) return undefined;
  if (!goalDriver.resume(session, resolved)) return undefined;
  return resolved;
}

/** Persist an explicit terminal state for a goal that cannot continue (for
 * example after a daemon restart that opts not to resume it). */
export async function terminatePersistedGoal(session: Session, state: GoalState, reason: string): Promise<void> {
  try {
    await session.introspection.emitGoalProgress({
      goalId: state.goalId,
      objective: state.objective,
      round: Math.max(1, state.round),
      status: "blocked",
      ...(state.maxRounds !== undefined ? { maxRounds: state.maxRounds } : {}),
      ...(state.maxStalls !== undefined ? { maxStalls: state.maxStalls } : {}),
      stalls: state.stalls,
      progress: false,
      reason,
      blockedReason: reason,
    });
  } catch {
    /* best-effort sealing */
  }
}

export interface GoalBootRecoveryCandidate {
  id: string;
  cwd?: string | null | undefined;
}

export interface GoalBootRecoveryDeps {
  listSessions(): Promise<GoalBootRecoveryCandidate[]> | GoalBootRecoveryCandidate[];
  readEvents(sessionId: string): Promise<Event[]> | Event[];
  /** Load a session from disk. May return null when the session cannot be
   * opened (owned elsewhere, missing cwd, unreadable). */
  loadSession(candidate: GoalBootRecoveryCandidate, state: GoalState): Promise<Session | null | undefined> | Session | null | undefined;
  /** Optional admission check; returning false persists the goal as
   * terminated instead of resuming it. */
  canResume?(state: GoalState, session: Session): boolean | Promise<boolean>;
  log?(line: string): void;
}

export interface GoalBootRecoverySummary {
  resumed: string[];
  terminated: string[];
  skipped: string[];
}

/** Daemon boot sweep for active goals. Every persisted goal whose latest
 * state is still `running` is either resumed on the process driver under its
 * original goalId/round/stall counters, or explicitly sealed with a terminal
 * goal_progress event so replay never sees a permanently "running" goal. */
export async function recoverUnfinishedGoalsOnBoot(deps: GoalBootRecoveryDeps): Promise<GoalBootRecoverySummary> {
  const summary: GoalBootRecoverySummary = { resumed: [], terminated: [], skipped: [] };
  let candidates: GoalBootRecoveryCandidate[];
  try {
    candidates = await deps.listSessions();
  } catch {
    return summary;
  }
  for (const candidate of candidates) {
    const id = candidate.id;
    try {
      const events = await deps.readEvents(id);
      const state = reconstructGoalState(events);
      if (!state || state.status !== "running" || !state.objective) {
        summary.skipped.push(id);
        continue;
      }
      if (hasGoalWork(id)) {
        summary.skipped.push(id);
        continue;
      }
      const live = liveSessions.get(id);
      let session: Session | undefined = live?.session;
      let loaded = false;
      if (!session) {
        session = (await deps.loadSession(candidate, state)) ?? undefined;
        if (!session) {
          summary.skipped.push(id);
          continue;
        }
        loaded = true;
      }
      if (!live) {
        registerUnattendedSession(session);
      }
      const allowed = deps.canResume ? await deps.canResume(state, session) : true;
      if (!allowed) {
        const reason = "goal terminated: daemon restart recovery declined to resume";
        await terminatePersistedGoal(session, state, reason);
        summary.terminated.push(id);
        deps.log?.(`${id}: ${reason}`);
        if (loaded) maybeReapUnattendedAfterGoal(id);
        continue;
      }
      const resumed = resumePersistedGoal(session, state);
      if (resumed) {
        summary.resumed.push(id);
        deps.log?.(`${id}: resumed goal ${resumed.goalId} at round ${resumed.round + 1}`);
        continue;
      }
      if (hasGoalWork(id)) {
        summary.skipped.push(id);
        continue;
      }
      const reason = "goal terminated: daemon restart recovery could not resume";
      await terminatePersistedGoal(session, state, reason);
      summary.terminated.push(id);
      deps.log?.(`${id}: ${reason}`);
      if (loaded) maybeReapUnattendedAfterGoal(id);
    } catch (err) {
      summary.skipped.push(id);
      deps.log?.(`${id}: recovery failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return summary;
}

/**
 * Events a reconnecting client missed, by cursor. `reset: true` means the
 * cursor fell off the bounded backlog (or the session is not live): the client
 * must refetch full history — guessing across a silent gap corrupts state.
 */
export function eventsSince(
  sessionId: string,
  sinceSeq: number,
  instanceId?: string,
): {
  events: Array<{ seq: number; event: import("@codepilot/core").Event }>;
  currentSeq: number;
  reset: boolean;
  instanceId: string;
} {
  const live = liveSessions.get(sessionId);
  if (!live) return { events: [], currentSeq: 0, reset: true, instanceId: "" };
  if (instanceId !== undefined && instanceId !== live.instanceId) {
    return {
      events: [],
      currentSeq: live.seq,
      reset: true,
      instanceId: live.instanceId,
    };
  }
  const missed = live.backlog.filter((b) => b.seq > sinceSeq);
  const covered = sinceSeq >= live.seq || (live.backlog.length > 0 && sinceSeq >= live.backlog[0]!.seq - 1);
  return {
    events: missed,
    currentSeq: live.seq,
    reset: !covered,
    instanceId: live.instanceId,
  };
}

export function sessionCursor(sessionId: string): { instanceId: string; currentSeq: number } | undefined {
  const live = liveSessions.get(sessionId);
  if (!live) return undefined;
  return { instanceId: live.instanceId, currentSeq: live.seq };
}

export function registerSession(ctx: ServerContext, session: Session): { sessionId: string; instanceId: string; currentSeq: number } {
  retainSession(ctx, session);
  attachSessionEvents(ctx, session);
  const cursor = sessionCursor(session.id);
  return {
    sessionId: session.id,
    instanceId: cursor?.instanceId ?? "",
    currentSeq: cursor?.currentSeq ?? 0,
  };
}

/** Wire request ids are `<sessionId>#<coreId>`. */
export function liveForRequest(requestId: string): LiveSession | undefined {
  const hash = requestId.indexOf("#");
  return hash > 0 ? liveSessions.get(requestId.slice(0, hash)) : undefined;
}

/** The shared live entry for `session`, or a private one for a session that
 * is not (or no longer) registered — then only `ctx` is asked. */
function liveFor(ctx: ServerContext, session: Session): LiveSession {
  return (
    liveSessions.get(session.id) ?? {
      session,
      holders: new Set([ctx]),
      prompts: new Map(),
      instanceId: randomUUID(),
      seq: 0,
      backlog: [],
    }
  );
}

/** Build a core `PermissionResolution` from a wire decision + optional
 * feedback. Feedback only matters on a deny; allow/always pass through as the
 * bare decision string. */
export function toResolution(decision: PermissionDecision | "abort", feedback?: string): PermissionResolution {
  if (decision === "abort") return { decision: "abort" };
  if (decision === "deny" && feedback && feedback.trim().length > 0) {
    return { decision: "deny", feedback };
  }
  return decision;
}

function defaultDecision(mode: PermissionMode | undefined): PermissionDecision {
  switch (mode) {
    case "yolo":
    case "auto-edit":
      return "allow";
    default:
      return "deny";
  }
}

/**
 * Issue a server-initiated `permission/request` and resolve with the client's
 * `permission/respond` decision. The wire requestId is `<sessionId>#<coreId>`
 * for global uniqueness; the client echoes it back unchanged.
 */
export async function requestPermissionFromClient(ctx: ServerContext, session: Session, req: CorePermissionRequest): Promise<PermissionResolution> {
  const live = liveFor(ctx, session);
  const params: PermissionRequestParams = {
    sessionId: session.id,
    requestId: `${session.id}#${req.requestId}`,
    toolName: req.toolName,
    input: req.input,
    reason: req.reason,
    ...(req.sandboxExpand ? { sandboxExpand: req.sandboxExpand } : {}),
    ...(req.sandboxEscalation ? { sandboxEscalation: true as const } : {}),
    ...(req.sandboxEscalationScope ? { sandboxEscalationScope: req.sandboxEscalationScope } : {}),
    ...(req.preview ? { preview: req.preview } : {}),
    ...(req.networkDomain ? { networkDomain: req.networkDomain } : {}),
    ...(req.alwaysProposal ? { alwaysProposal: req.alwaysProposal } : {}),
    ...(req.pluginName ? { pluginName: req.pluginName } : {}),
    ...(req.profile ? { profile: req.profile } : {}),
    ...(req.provenance ? { provenance: req.provenance } : {}),
  };
  return new Promise<PermissionResolution>((settle) => {
    const p: PendingPrompt = {
      kind: "permission",
      params,
      settle,
      declined: new Set(),
    };
    live.prompts.set(params.requestId, p);
    // Headless connections (interactivePrompts explicitly false) cannot answer;
    // routing to them would hang the prompt. When no capable holder exists the
    // prompt fails closed immediately instead of waiting forever.
    const capable = [...live.holders].filter((h) => clientAcceptsPrompts(h.clientCapabilities));
    if (capable.length === 0) {
      live.prompts.delete(params.requestId);
      rememberSettledPrompt(params.requestId);
      settle("deny");
      return;
    }
    for (const h of capable) sendPrompt(live, p, h);
  });
}

/**
 * Issue a server-initiated `question/request` and resolve with the client's
 * `question/respond` answers. Same `<sessionId>#<id>` wire-id as permission.
 * Transport failure resolves with empty answers (fail-closed).
 */
export async function requestQuestionFromClient(ctx: ServerContext, session: Session, req: CoreQuestionRequest): Promise<QuestionAnswers> {
  const live = liveFor(ctx, session);
  const params: QuestionRequestParams = {
    sessionId: session.id,
    requestId: `${session.id}#${req.requestId}`,
    questions: req.questions,
    ...(req.source ? { source: req.source } : {}),
  };
  return new Promise<QuestionAnswers>((settle) => {
    const p: PendingPrompt = {
      kind: "question",
      params,
      settle,
      declined: new Set(),
    };
    live.prompts.set(params.requestId, p);
    const capable = [...live.holders].filter((h) => clientAcceptsPrompts(h.clientCapabilities));
    if (capable.length === 0) {
      live.prompts.delete(params.requestId);
      rememberSettledPrompt(params.requestId);
      settle({});
      return;
    }
    for (const h of capable) sendPrompt(live, p, h);
  });
}

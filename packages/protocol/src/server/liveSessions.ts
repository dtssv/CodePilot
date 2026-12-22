import type {
  PermissionDecision,
  PermissionMode,
  PermissionRequest as CorePermissionRequest,
  PermissionResolution,
  QuestionAnswers,
  QuestionRequest as CoreQuestionRequest,
  Session,
} from "@codepilot/core";
import { driveGoalRounds, GoalLoopDriver } from "@codepilot/core";
import type { ServerContext } from "./context.js";
import { clientAcceptsPrompts, type Peer } from "../rpc.js";
import type {
  EventParams,
  PermissionRequestParams,
  PromptResolvedParams,
  QuestionRequestParams,
  UsageParams,
} from "./wireTypes.js";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";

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
  /** Monotonic per-session event cursor, assigned at the shared relay. Every
   * follower sees the same numbering, so a reconnecting client can present its
   * last seen seq and receive exactly what it missed. */
  seq: number;
  /** Bounded replay backlog of `{seq, event}` for reconnect catch-up. When a
   * client's cursor falls off the back the only correct answer is a reset —
   * silent gaps would corrupt client state worse than a refetch. */
  backlog: Array<{ seq: number; event: import("@codepilot/core").Event }>;
  /** Unsubscribe of the single shared relay subscription, when started. */
  relay?: () => void;
  /** Registered by the daemon itself with zero holders (unattended crash
   * auto-resume). While the flag is set and no holder is attached, reaching
   * idle disposes the session — nothing else reaps a holder-less entry. */
  unattended?: boolean;
}

export const liveSessions = new Map<string, LiveSession>();

function isBusySession(session: Session): boolean {
  try {
    return typeof session.turns.isBusy === "function" && session.turns.isBusy();
  } catch {
    return false;
  }
}

/** Record that `ctx` now holds `session` (idempotent per connection). */
function retainSession(ctx: ServerContext, session: Session): void {
  ctx.sessions.set(session.id, session);
  const live = liveSessions.get(session.id);
  if (live) live.holders.add(ctx);
  else liveSessions.set(session.id, { session, holders: new Set([ctx]), prompts: new Map(), seq: 0, backlog: [] });
}

/** Release `sessionId` for this connection. When no holders remain: keep a busy
 * session alive for reconnect (unless `force`), otherwise fail-closed pending
 * prompts and dispose. */
export async function releaseSession(
  ctx: ServerContext,
  sessionId: string,
  opts: { force?: boolean } = {},
): Promise<void> {
  if (!ctx.sessions.delete(sessionId)) return; // this connection didn't hold it
  const unsub = ctx.sessionSubs.get(sessionId);
  if (unsub) { try { unsub(); } catch { /* ignore */ } ctx.sessionSubs.delete(sessionId); }
  ctx.goalDriver.discard(sessionId);
  const live = liveSessions.get(sessionId);
  if (!live) return;
  live.holders.delete(ctx);
  if (live.holders.size === 0) {
 // Browser refresh / tab close: detach UI but let an in-flight prompt keep
 // running. Pending permission/question prompts stay queued for replay on
 // the next resume. Explicit shutdown passes force to tear everything down.
    if (!opts.force && isBusySession(live.session)) {
      return;
    }
    for (const p of Array.from(live.prompts.values())) failClosed(live, p, ctx.defaultPermissionMode);
    liveSessions.delete(sessionId);
    if (live.relay) { try { live.relay(); } catch { /* ignore */ } live.relay = undefined; }
    try { await live.session.lifecycle.dispose(); } catch { /* ignore */ }
  } else {
 // Another client may still answer; only give up if every remaining
 // holder has already declined.
    for (const p of Array.from(live.prompts.values())) {
      if ([...live.holders].every((h) => p.declined.has(h))) failClosed(live, p, ctx.defaultPermissionMode);
    }
  }
}

function failClosed(live: LiveSession, p: PendingPrompt, mode: PermissionMode): void {
  if (p.kind === "permission") settlePrompt(live, p.params.requestId, defaultDecision(mode), null);
  else settlePrompt(live, p.params.requestId, {}, null);
}

/** Resolve a pending prompt once and tell every other holder to dismiss it. */
export function settlePrompt(
  live: LiveSession,
  requestId: string,
  value: PermissionResolution | QuestionAnswers,
  from: ServerContext | null,
): boolean {
  const p = live.prompts.get(requestId);
  if (!p) return false;
  live.prompts.delete(requestId);
  if (p.kind === "permission") p.settle(value as PermissionResolution);
  else p.settle(value as QuestionAnswers);
  const method = p.kind === "permission" ? "permission/resolved" : "question/resolved";
  for (const h of live.holders) {
    if (h === from) continue;
    void h.peer
      .notify<PromptResolvedParams>(method, { sessionId: live.session.id, requestId })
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
    .request<typeof p.params, { decision?: PermissionDecision; feedback?: string; answers?: QuestionAnswers } | undefined>(method, p.params)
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
 * Record a model-requested goal loop (from `start_goal`) as pending. Not
 * started here — waits for the triggering turn to settle, then
 * `maybeStartGoalLoop` takes over.
 */
export function recordPendingGoal(
  ctx: ServerContext,
  sessionId: string,
  req: { objective: string; maxRounds?: number },
): boolean {
  return ctx.goalDriver.record(sessionId, req);
}

/** Queue a goal on a live session: start now when idle, else run at the next
 * idle status (same path as `start_goal`). */
export function queueSessionGoal(
  ctx: ServerContext,
  session: Session,
  req: { objective: string; maxRounds?: number },
): { accepted: true; running: boolean } {
  return ctx.goalDriver.queue(session, req);
}

/**
 * On a turn settling idle: if this session has a pending goal and no loop is
 * driving, consume it and start `driveGoalRounds`. `activeGoalLoops` guards
 * against re-entry (one loop at a time).
 */
function maybeStartGoalLoop(ctx: ServerContext, session: Session): void {
  ctx.goalDriver.maybeStart(session);
}

/** Backlog cap per live session. A turn emits tens of events; 2000 covers even
 * a long disconnect mid-turn without unbounded memory per idle-live session. */
const EVENT_BACKLOG_CAP = 2000;

/** One shared relay subscription per live session: cursor numbering, bounded
 * backlog, wire-prompt retirement, fan-out to every current holder. `onIdle`
 * runs on each terminal idle status — connection-registered sessions drive
 * pending goal rounds there; unattended registrations reap themselves. */
function attachSharedRelay(
  session: Session,
  onIdle?: (entry: LiveSession) => void,
): { unsubscribe: () => void } {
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
        .notify<EventParams>("event", { sessionId: session.id, event: e, seq })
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

function attachSessionEvents(ctx: ServerContext, session: Session): { unsubscribe: () => void } {
  // When a turn settles (idle) and the model requested a goal loop this
  // session (via `start_goal`), take over driving rounds now. We wait for the
  // triggering turn to finish: goal rounds explicitly use next-turn queue
  // admission, so driving here lets the loop's own prompts run cleanly.
  return attachSharedRelay(session, () => maybeStartGoalLoop(ctx, session));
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
    try { entry.relay(); } catch { /* ignore */ }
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
    seq: 0,
    backlog: [],
    unattended: true,
  });
  attachSharedRelay(session, (entry) => reapUnattendedEntry(session.id, entry));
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

/**
 * Events a reconnecting client missed, by cursor. `reset: true` means the
 * cursor fell off the bounded backlog (or the session is not live): the client
 * must refetch full history — guessing across a silent gap corrupts state.
 */
export function eventsSince(
  sessionId: string,
  sinceSeq: number,
): { events: Array<{ seq: number; event: import("@codepilot/core").Event }>; currentSeq: number; reset: boolean } {
  const live = liveSessions.get(sessionId);
  if (!live) return { events: [], currentSeq: 0, reset: true };
  const missed = live.backlog.filter((b) => b.seq > sinceSeq);
  const covered = sinceSeq >= live.seq || (live.backlog.length > 0 && sinceSeq >= live.backlog[0]!.seq - 1);
  return { events: missed, currentSeq: live.seq, reset: !covered };
}

export function registerSession(
  ctx: ServerContext,
  session: Session,
): { sessionId: string } {
  retainSession(ctx, session);
  attachSessionEvents(ctx, session);
  return { sessionId: session.id };
}

/** Build the per-connection goal-loop driver: loop failures surface to this
 * connection's client as error events. */
export function createGoalDriver(peer: Pick<Peer, "notify">): GoalLoopDriver {
  return new GoalLoopDriver({
    onError: (sessionId, message) => {
      void peer
        .notify<EventParams>("event", {
          sessionId,
          event: withRecoveryHint({ type: "error", message, recoverable: false }),
        })
        .catch(() => {});
    },
  });
}

/** Wire request ids are `<sessionId>#<coreId>`. */
export function liveForRequest(requestId: string): LiveSession | undefined {
  const hash = requestId.indexOf("#");
  return hash > 0 ? liveSessions.get(requestId.slice(0, hash)) : undefined;
}

/** The shared live entry for `session`, or a private one for a session that
 * is not (or no longer) registered — then only `ctx` is asked. */
function liveFor(ctx: ServerContext, session: Session): LiveSession {
  return liveSessions.get(session.id) ?? { session, holders: new Set([ctx]), prompts: new Map(), seq: 0, backlog: [] };
}

/** Build a core `PermissionResolution` from a wire decision + optional
 * feedback. Feedback only matters on a deny; allow/always pass through as the
 * bare decision string. */
export function toResolution(
  decision: PermissionDecision | "abort",
  feedback?: string,
): PermissionResolution {
  if (decision === "abort") return { decision: "abort" };
  if (decision === "deny" && feedback && feedback.trim().length > 0) {
    return { decision: "deny", feedback };
  }
  return decision;
}

function defaultDecision(mode: PermissionMode): PermissionDecision {
  switch (mode) {
    case "yolo":
    case "auto-edit":
      return "allow";
    // `auto` / `dont-ask` resolve soft asks inside the agent (classifier /
    // immediate deny); if a request still reaches here with no handler, fail
    // closed like `ask`.
    case "auto":
    case "dont-ask":
    case "ask":
    default:
      return "deny";
  }
}

/**
 * Issue a server-initiated `permission/request` and resolve with the client's
 * `permission/respond` decision. The wire requestId is `<sessionId>#<coreId>`
 * for global uniqueness; the client echoes it back unchanged.
 */
export async function requestPermissionFromClient(
  ctx: ServerContext,
  session: Session,
  req: CorePermissionRequest,
): Promise<PermissionResolution> {
  const live = liveFor(ctx, session);
  const params: PermissionRequestParams = {
    sessionId: session.id,
    requestId: `${session.id}#${req.requestId}`,
    toolName: req.toolName,
    input: req.input,
    reason: req.reason,
    ...(req.sandboxExpand ? { sandboxExpand: req.sandboxExpand } : {}),
    ...(req.sandboxEscalation ? { sandboxEscalation: true as const } : {}),
    ...(req.preview ? { preview: req.preview } : {}),
    ...(req.networkDomain ? { networkDomain: req.networkDomain } : {}),
    ...(req.alwaysProposal ? { alwaysProposal: req.alwaysProposal } : {}),
  };
  return new Promise<PermissionResolution>((settle) => {
    const p: PendingPrompt = { kind: "permission", params, settle, declined: new Set() };
    live.prompts.set(params.requestId, p);
    // Headless connections (interactivePrompts explicitly false) cannot answer;
    // routing to them would hang the prompt. When no capable holder exists the
    // prompt fails closed immediately instead of waiting forever.
    const capable = [...live.holders].filter((h) => clientAcceptsPrompts(h.clientCapabilities));
    if (capable.length === 0) {
      live.prompts.delete(params.requestId);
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
export async function requestQuestionFromClient(
  ctx: ServerContext,
  session: Session,
  req: CoreQuestionRequest,
): Promise<QuestionAnswers> {
  const live = liveFor(ctx, session);
  const params: QuestionRequestParams = {
    sessionId: session.id,
    requestId: `${session.id}#${req.requestId}`,
    questions: req.questions,
  };
  return new Promise<QuestionAnswers>((settle) => {
    const p: PendingPrompt = { kind: "question", params, settle, declined: new Set() };
    live.prompts.set(params.requestId, p);
    const capable = [...live.holders].filter((h) => clientAcceptsPrompts(h.clientCapabilities));
    if (capable.length === 0) {
      live.prompts.delete(params.requestId);
      settle({});
      return;
    }
    for (const h of capable) sendPrompt(live, p, h);
  });
}
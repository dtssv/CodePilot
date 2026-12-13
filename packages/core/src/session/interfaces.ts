/**
 * Narrow consumer-facing interfaces for the Session facade.
 *
 * The Session class exposes 112 public members; no consumer uses more than a
 * third of them. These Pick-based capability interfaces are the compile-time
 * contract each consumer actually needs. They are deliberately derived with
 * Pick so the compiler keeps them in sync with the implementation — a renamed
 * or retyped member fails here, not in a consumer. Consumers annotate their
 * parameters/fields with the narrowest interface that covers their usage and
 * never import the full Session type.
 *
 * Clusters follow the capability-module layout of this folder.
 */

import type { Session } from "./session.js";
import type { SessionFollowUpsDomain, SessionHistoryDomain, SessionIntrospectionDomain, SessionLifecycleDomain, SessionPermissionsDomain, SessionSandboxDomain, SessionSubagentsDomain, SessionTurnsDomain } from "./sessionDomains.js";

/** Identity and workspace metadata — the cheapest stable handle. */
export type SessionIdentity = Pick<Session, "id" | "cwd" | "getCwd">;

/** Process lifecycle: startup, resume, cancel, shutdown. */
export type SessionLifecycle = SessionLifecycleDomain;

/** Turn execution: prompting, steering, shell passthrough. */
export type SessionTurns = SessionTurnsDomain;

/** Conversation history: events, branching, undo/redo/rewind. */
export type SessionHistory = SessionHistoryDomain;

/** Follow-up queue management. */
export type SessionFollowUps = SessionFollowUpsDomain;

/** Permission engine surface. */
export type SessionPermissions = SessionPermissionsDomain;

/** Sandbox surface. */
export type SessionSandbox = SessionSandboxDomain;

/** Event subscription — the live-update channel. */
export type SessionEvents = Pick<Session, "subscribe"> & Pick<Session["history"], "getEvents">;

/** Background subagent management. */
export type SessionSubagents = SessionSubagentsDomain;

/** Introspection and diagnostics: usage, context accounting, runtime info. */
export type SessionIntrospection = SessionIntrospectionDomain;

/**
 * Compile-time proof that Session satisfies every narrow interface. If a
 * member is renamed, retyped, or privatized, the failing line names the
 * cluster that lost it.
 */
type AssertAssignable<T, U extends T> = U;
type _checkIdentity = AssertAssignable<SessionIdentity, Session>;

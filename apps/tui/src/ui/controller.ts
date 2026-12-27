/**
 * SessionController + PermissionBridge — narrow façades the TUI uses to reach
 * `@codepilot/core`, keeping React render pure and providing one seam for a
 * mock backend.
 */
import type {
  CodepilotConfig,
  GoalRunResult,
  PermissionResolution,
  PermissionProfile,
  PermissionMode,
  QuestionAnswers,
  QuestionRequest,
  RichSessionSummary,
  SessionPublic,
  SessionSummary,
} from "@codepilot/core";

export interface CoreSessionController {
  kind: "core";
  core: typeof import("@codepilot/core");
  cwd: string;
  /** Set after a /resume, otherwise undefined. */
  resumeId?: string;
}

export interface MockSessionController {
  kind: "mock";
  listSessions(): Promise<SessionSummary[]>;
  runGoal(opts: { objective: string; cwd: string }): Promise<GoalRunResult>;
}

/** Attached to a running `serve`: sessions live on the server and every
 * client following one sees the same live stream. */
export interface RemoteSessionController {
  kind: "remote";
  cwd: string;
  /** Every session the server knows (the whole ~/.codepilot/sessions). */
  listSessions(): Promise<RichSessionSummary[]>;
  /** Follow another server session; resolves to its session handle. */
  openSession(id: string): Promise<SessionPublic>;
  /** Rename/delete round-trip to the server hosting the transcripts. */
  renameSession(id: string, name: string): Promise<void>;
  deleteSession(id: string): Promise<void>;
  setSessionPinned(id: string, pinned: boolean): Promise<void>;
  setSessionArchived(id: string, archived: boolean): Promise<void>;
}

export type SessionController = CoreSessionController | MockSessionController | RemoteSessionController;

/**
 * Bridge between the React UI and the (async) permission callback core sees.
 * cli.tsx wires onPermissionRequest→waitDecision; the UI calls `resolve`.
 */
export interface PermissionBridge {
  /** UI subscribes to know when a request is waiting for the user. */
  onPending(listener: (req: PendingPermission) => void): () => void;
  /** Core awaits this; resolved when the UI calls `resolve`. */
  waitDecision(req: PendingPermission): Promise<PermissionResolution>;
  /** UI calls this when the user decides. A deny may carry a `feedback`
   * message (decline-with-feedback) the model sees as the tool result. */
  resolve(requestId: string, resolution: PermissionResolution): void;
  /** Another client answered first: drop the waiter and hide the prompt. */
  dismiss(requestId: string): void;
  onDismiss(listener: (requestId: string) => void): () => void;
}

export interface PendingPermission {
  requestId: string;
  toolName: string;
  input: unknown;
  reason: string;
  preview?: string;
  /** Domain-gated network call (web_fetch / web_search): option 2 allows this
   * host for the session, option 3 also saves `rule` to the project config. */
  networkDomain?: {
    host: string;
    hosts: string[];
    kind: "fetch" | "search" | "bash";
    rule: string;
  };
  /** Out-of-sandbox write: the always buttons mean "grant this folder". */
  sandboxExpand?: { path: string };
  /** Jail-drop escalation: always means a session-scoped unsandboxed rule. */
  sandboxEscalation?: true;
  /** Concrete fence an escalation retry widens. */
  sandboxEscalationScope?: import("@codepilot/core").SandboxEscalationScope;
  /** Server-computed always-grant shape: exactly the rules it records, or
   * absent when no grant can settle this ask — buttons hidden, not no-op. */
  alwaysProposal?: {
    rules: string[];
    exact?: boolean;
    triggers?: string[];
    why?: string;
  };
  /** Decision-time shared permission/sandbox explanation. */
  profile?: PermissionProfile;
  provenance?: import("@codepilot/core").PolicyProvenance;
  pluginName?: string;
}

/**
 * Bridge for model-requested goal loops (`start_goal`). core's `onGoalRequest`
 * calls `request`; the UI subscribes via `onPending` to drive rounds.
 */
export interface GoalBridge {
  /** core calls this from onGoalRequest; returns true to accept the request. */
  request(sessionId: string, req: { objective: string; maxRounds?: number }): boolean;
  /** UI subscribes to learn when a goal loop was requested. */
  onPending(listener: (sessionId: string, req: { objective: string; maxRounds?: number }) => void): () => void;
}

/** Minimal GoalBridge implementation: fan a request out to one listener. */
export function createGoalBridge(): GoalBridge {
  let listener: ((sessionId: string, req: { objective: string; maxRounds?: number }) => void) | undefined;
  return {
    request(sessionId, req) {
      listener?.(sessionId, req);
      return true;
    },
    onPending(l) {
      listener = l;
      return () => {
        if (listener === l) listener = undefined;
      };
    },
  };
}

/**
 * Bridge between the React UI and the (async) onAskUser callback core sees.
 * cli.tsx wires onAskUser→waitAnswers; the UI calls `resolve`.
 */
export interface QuestionBridge {
  /** UI subscribes to know when a question request is waiting for the user. */
  onPending(listener: (req: QuestionRequest) => void): () => void;
  /** Core awaits this; resolved when the UI calls `resolve`. */
  waitAnswers(req: QuestionRequest): Promise<QuestionAnswers>;
  /** UI calls this when the user has answered every question. */
  resolve(requestId: string, answers: QuestionAnswers): void;
  /** Another client answered first: drop the waiter and hide the prompt. */
  dismiss(requestId: string): void;
  onDismiss(listener: (requestId: string) => void): () => void;
}

/** Shared dismiss plumbing for both bridges. */
function dismissable(waiters: Map<string, { reject: (e: Error) => void }>): {
  dismiss(requestId: string): void;
  onDismiss(listener: (requestId: string) => void): () => void;
} {
  const listeners = new Set<(requestId: string) => void>();
  return {
    dismiss(requestId) {
      const w = waiters.get(requestId);
      if (w === undefined) return;
      waiters.delete(requestId);
      w.reject(new Error("answered by another client"));
      for (const l of listeners) l(requestId);
    },
    onDismiss(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Concrete question bridge. Mirrors createPermissionBridge: each pending
 * request gets its own waiter entry keyed by requestId.
 */
export function createQuestionBridge(): QuestionBridge {
  const waiters = new Map<string, { resolve: (a: QuestionAnswers) => void; reject: (e: Error) => void }>();
  const listeners = new Set<(req: QuestionRequest) => void>();

  return {
    onPending(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    waitAnswers(req) {
      return new Promise<QuestionAnswers>((resolve, reject) => {
        waiters.set(req.requestId, { resolve, reject });
        for (const l of listeners) l(req);
      });
    },
    resolve(requestId, answers) {
      const w = waiters.get(requestId);
      if (w === undefined) {
        // Stale id; ignore.
        return;
      }
      waiters.delete(requestId);
      w.resolve(answers);
    },
    ...dismissable(waiters),
  };
}

export interface ActiveSession {
  session: SessionPublic;
  model: string | undefined;
  permissionMode: PermissionMode;
  reset(opts: { cwd?: string; resumeId?: string; model?: string; permissionMode?: PermissionMode; config?: CodepilotConfig }): Promise<ActiveSession>;
  listSessions(): Promise<SessionSummary[]>;
  onPermissionRequest(req: PendingPermission): Promise<PermissionResolution>;
}

/**
 * Concrete permission bridge. Thread-safe-ish: each pending request gets its
 * own entry; resolve unblocks exactly the waiter for that requestId.
 */
export function createPermissionBridge(): PermissionBridge {
  const waiters = new Map<string, { resolve: (d: PermissionResolution) => void; reject: (e: Error) => void }>();
  const listeners = new Set<(req: PendingPermission) => void>();

  return {
    onPending(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    waitDecision(req) {
      return new Promise<PermissionResolution>((resolve, reject) => {
        waiters.set(req.requestId, { resolve, reject });
        for (const l of listeners) l(req);
      });
    },
    resolve(requestId, resolution) {
      const w = waiters.get(requestId);
      if (w === undefined) {
        // No waiter: caller passed a stale id; ignore.
        return;
      }
      waiters.delete(requestId);
      w.resolve(resolution);
    },
    ...dismissable(waiters),
  };
}

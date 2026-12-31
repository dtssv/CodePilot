// Pure session projection: one fold over the event log deriving the states
// every consumer (resume, reconcile, rewind, fork, UI) otherwise re-walks
// ad hoc. io-free by construction — callers pass events, get data back.

import type { Event } from "@codepilot/contracts/events.js";
import { buildToolInvocationLedger, type ToolInvocationLedgerEntry } from "./invocationLedger.js";
import { type BranchTree, buildBranchTree, selectBranchLeafFromTree } from "./treePath.js";

type StatusEvent = Extract<Event, { type: "status" }>;

/** Turn/machine state as the log alone tells it. `lastStatus`/`lastClaim` are
 * the most recent status row anywhere in the log — a crash leaves the last
 * one reading "running"/"waiting_permission" forever, which is precisely how
 * interrupted recovery detects a stale run. */
interface ProjectedRunState {
  lastStatus: StatusEvent["status"] | null;
  lastClaim: StatusEvent["claim"] | undefined;
  /** Highest turn number any execution claim carried — the floor a resumed
   * session's turn counter must not restart below. */
  maxClaimTurn: number;
  /** True when the log's last word is a mid-flight run — the crash signature. */
  interruptedMidFlight: boolean;
}

interface ProjectedTurns {
  /** Count of user messages — the turn numbering base a resumed session
   * continues from. */
  userTurns: number;
  /** Index of the last user message, or -1 when the log has none. */
  lastUserIndex: number;
  /** The log's meaningful tail is an error row — the "retry from here"
   * affordance condition. Transient bookkeeping events (status/usage/
   * activity/mode) are skipped when judging, mirroring the UI. */
  endsInError: boolean;
}

interface ProjectedCompaction {
  count: number;
  lastIndex: number;
  /** Degradation tier of the newest boundary, when it carries one. */
  lastLevel: string | undefined;
}

export interface SessionProjection {
  run: ProjectedRunState;
  turns: ProjectedTurns;
  tools: {
    ledger: ToolInvocationLedgerEntry[];
    /** Tool calls the log never paired with a result — orphans a crash
     * recovery pass must seal. */
    unansweredCallIds: string[];
  };
  branch: {
    tree: BranchTree;
    leafNodeId: string | undefined;
  };
  compaction: ProjectedCompaction;
}

/** Highest turn floor recorded by user messages / execution claims. Lightweight
 * alternative to a full projection when only resume turn numbering is needed. */
export function sessionTurnFloor(events: readonly Event[]): number {
  let maxClaimTurn = 0;
  let userTurns = 0;
  for (const e of events) {
    if (e.type === "status" && e.claim && typeof e.claim.turn === "number") {
      maxClaimTurn = Math.max(maxClaimTurn, e.claim.turn);
    } else if (e.type === "message" && e.role === "user") {
      userTurns += 1;
    }
  }
  return Math.max(maxClaimTurn, userTurns);
}

/** Transient rows skipped when judging what the log "ends with" — aligned
 * with the web UI skip set so resume affordances agree across clients. */
const TRANSIENT_TAIL_TYPES = new Set(["status", "usage", "activity", "mode", "model", "request", "doom_loop", "pin", "context_injection"]);

/** Fold the event log into the session projection. Pure: same events in,
 * same projection out, no clocks, no io. */
export function foldSessionProjection(events: readonly Event[]): SessionProjection {
  let lastStatus: ProjectedRunState["lastStatus"] = null;
  let lastClaim: ProjectedRunState["lastClaim"];
  let userTurns = 0;
  let lastUserIndex = -1;
  let compactionCount = 0;
  let compactionLastIndex = -1;
  let compactionLastLevel: string | undefined;
  let endsInError = false;

  let maxClaimTurn = 0;
  const callIds = new Set<string>();
  const answered = new Set<string>();
  const registerResult = (id: unknown): void => {
    if (typeof id === "string" && id.length > 0) answered.add(id);
  };

  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.type === "status") {
      lastStatus = e.status;
      if (e.claim) {
        lastClaim = e.claim;
        if (typeof e.claim.turn === "number") maxClaimTurn = Math.max(maxClaimTurn, e.claim.turn);
      }
    } else if (e.type === "message" && e.role === "user") {
      userTurns += 1;
      lastUserIndex = i;
    } else if (e.type === "compaction") {
      compactionCount += 1;
      compactionLastIndex = i;
      compactionLastLevel = (e as { level?: string | undefined }).level;
    }
    // Tool-call pairing reads both envelope shapes: standalone rows and
    // blocks embedded in assistant messages.
    if (e.type === "tool_call") {
      callIds.add(e.id);
    } else if (e.type === "tool_result") {
      registerResult((e as { toolCallId?: string | undefined }).toolCallId);
    } else if (e.type === "message" && e.role === "assistant" && Array.isArray(e.content)) {
      for (const b of e.content as {
        type?: string | undefined;
        id?: string | undefined;
      }[]) {
        if (b.type === "tool_use" && typeof b.id === "string") callIds.add(b.id);
      }
    } else if (e.type === "message" && Array.isArray(e.content)) {
      for (const b of e.content as {
        type?: string | undefined;
        toolCallId?: string | undefined;
      }[]) {
        if (b.type === "tool_result") registerResult(b.toolCallId);
      }
    }
  }

  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (TRANSIENT_TAIL_TYPES.has(e.type)) continue;
    endsInError = e.type === "error";
    break;
  }

  const ledger = buildToolInvocationLedger(events as Event[]);
  const unansweredCallIds = [...callIds].filter((id) => !answered.has(id));
  const tree = buildBranchTree(events);
  const leafNodeId = selectBranchLeafFromTree(events, tree);

  return {
    run: {
      lastStatus,
      lastClaim,
      maxClaimTurn,
      interruptedMidFlight: lastStatus === "running" || lastStatus === "waiting_permission",
    },
    turns: { userTurns, lastUserIndex, endsInError },
    tools: { ledger, unansweredCallIds },
    branch: { tree, leafNodeId },
    compaction: {
      count: compactionCount,
      lastIndex: compactionLastIndex,
      lastLevel: compactionLastLevel,
    },
  };
}

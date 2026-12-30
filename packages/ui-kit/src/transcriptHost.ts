/** Host-state helpers shared by clients using the transcript projection. */

import type { AgentMode, FollowUpItem, PlanStep, UsageInfo } from "@codepilot/contracts";
import type { ActivitySnapshot, ProjectionNotice, ProjectionStateEffect, TranscriptProjectionPolicy, TurnBudgetSnapshot } from "./transcriptProjectionTypes.js";

export interface ProjectionEffectCarrier {
  status?: string | undefined;
  activity?: ActivitySnapshot | undefined;
  turnBudget?: TurnBudgetSnapshot | undefined;
  usage: UsageInfo;
  plan?: PlanStep[] | undefined;
  followUps?: FollowUpItem[] | undefined;
  model?: string | undefined;
  providerId?: string | undefined;
  agentMode?: AgentMode | undefined;
  requestStartedAt?: number | undefined;
}

export function addUsageInfo(a: UsageInfo, b: UsageInfo): UsageInfo {
  const sum = (x?: number, y?: number): number | undefined => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: sum(a.cacheRead, b.cacheRead),
    cacheWrite: sum(a.cacheWrite, b.cacheWrite),
    costUSD: sum(a.costUSD, b.costUSD),
  };
}

/** Apply the state-vector portion of a projection effect to any host state
 * carrying the common transcript fields. Rendering rows are handled by the
 * projection itself; this helper only prevents each client from re-implementing
 * the same scalar bookkeeping. */
export function applyProjectionStateEffect<S extends ProjectionEffectCarrier>(state: S, effect: ProjectionStateEffect): S {
  const updates: Partial<ProjectionEffectCarrier> = {};
  if (effect.status !== undefined) updates.status = effect.status;
  if (effect.activity !== undefined) updates.activity = effect.activity;
  if (effect.clearActivity === true) updates.activity = undefined;
  if (effect.turnBudget !== undefined) updates.turnBudget = effect.turnBudget;
  if (effect.clearTurnBudget === true) updates.turnBudget = undefined;
  if (effect.usageDelta !== undefined) updates.usage = addUsageInfo(state.usage, effect.usageDelta);
  if (effect.plan !== undefined) updates.plan = effect.plan;
  if (effect.followUps !== undefined) updates.followUps = effect.followUps;
  if (effect.model !== undefined) {
    updates.model = effect.model.model;
    updates.providerId = effect.model.providerId ?? state.providerId;
  }
  if (effect.agentMode !== undefined) updates.agentMode = effect.agentMode;
  if (effect.requestStartedAt !== undefined) updates.requestStartedAt = effect.requestStartedAt;
  return { ...state, ...updates } as S;
}

/** Terminal scrollback profile: only a live suffix can be withdrawn, plans
 * update in place while active, and durable operational rows carry control-plane
 * evidence that a DOM host usually surfaces in side panels. */
export const terminalTranscriptProjectionPolicy: TranscriptProjectionPolicy = {
  cleanupTransient: "suffix",
  planRows: "upsert-live",
  transientError: "row",
  modelNotice: true,
  mirrorModeRequest: true,
  goalProgressRow: true,
};

/** DOM transcript profile: rows can be filtered anywhere, plans update as
 * markers in a re-renderable tree, and transient control-plane noise belongs in
 * toast/panel surfaces rather than sticky terminal rows. */
export const domTranscriptProjectionPolicy: TranscriptProjectionPolicy = {
  cleanupTransient: "everywhere",
  planRows: "append",
  transientError: "notice",
  ignoredSystemNoticeKinds: ["sandbox_escalation_verdict"],
  modelNotice: false,
  mirrorModeRequest: false,
  goalProgressRow: false,
};

/** Platform-local copy for structured projection notices. Templates and
 * truncation semantics stay shared; only user-facing wording is host-local. */
export interface ProjectionNoticeCopy {
  transientError?: string | undefined;
  providerCapabilityDegraded: string;
  switchedProvider: string;
  verifyingContinuing: string;
  previousRunInterrupted: string;
  backgroundSubagentUpdated: string;
  systemNotice: string;
  mode: (mode: AgentMode) => string;
  model: (model: string, providerId?: string) => string;
  goalRequest?: ((objective: string) => string) | undefined;
  goalPrefix: string;
  editPrefix: string;
  interruptedToolNoun: string;
  stopReasonMax: number;
  /** Notice categories a host chooses never to surface as transient toasts. */
  mutedNoticeKinds?: readonly ProjectionNotice["kind"][] | undefined;
  /** Optional host-local formatter for goal progress lines. */
  goalProgress?: ((notice: Extract<ProjectionNotice, { kind: "goal_progress" }>) => string) | undefined;
  /** Optional host-local formatter for multi-file edit progress lines. */
  editProgress?:
    | ((notice: { path: string; name: string; index: number; total: number }) => string)
    | undefined;
  /** Optional host-local formatter for interrupted-run recovery notices. */
  interruptedRun?:
    | ((notice: Extract<ProjectionNotice, { kind: "interrupted_run" }>) => string)
    | undefined;
}

export function formatProjectionNotice(notice: ProjectionNotice | undefined, copy: ProjectionNoticeCopy): string | undefined {
  if (!notice) return undefined;
  if (copy.mutedNoticeKinds?.includes(notice.kind)) return undefined;
  switch (notice.kind) {
    case "transient_error":
      return copy.transientError;
    case "provider_capability_degraded":
      return `${copy.providerCapabilityDegraded}: ${notice.detail}`;
    case "provider_failover":
      return `${copy.switchedProvider}: ${notice.from} → ${notice.to} (${notice.failureKind})`;
    case "stop_continue": {
      const max = copy.stopReasonMax;
      const short = notice.reason.length > max ? `${notice.reason.slice(0, max - 3)}…` : notice.reason;
      return `${copy.verifyingContinuing} (${notice.count}/${notice.cap}): ${short}`;
    }
    case "mode":
      return copy.mode(notice.mode);
    case "model":
      return copy.model(notice.model, notice.providerId);
    case "goal_request":
      return copy.goalRequest?.(notice.objective);
    case "goal_progress": {
      if (copy.goalProgress) return copy.goalProgress(notice);
      const cap = notice.maxRounds ? `/${notice.maxRounds}` : "";
      const tail =
        notice.status === "running"
          ? "running…"
          : notice.status === "completed"
            ? `completed${notice.reason ? ` — ${notice.reason}` : ""}`
            : notice.status === "blocked"
              ? `blocked${notice.blockedReason ? ` — ${notice.blockedReason}` : ""}`
              : `round limit${notice.reason ? ` — ${notice.reason}` : ""}`;
      return `${copy.goalPrefix} · round ${notice.round}${cap} · ${tail}`;
    }
    case "edit_progress": {
      const name = notice.path.split("/").pop() ?? notice.path;
      if (copy.editProgress) return copy.editProgress({ path: notice.path, name, index: notice.index, total: notice.total });
      return `${copy.editPrefix} ${name} · ${notice.index + 1}/${notice.total}`;
    }
    case "interrupted_run": {
      if (copy.interruptedRun) return copy.interruptedRun(notice);
      const suffix = notice.names.length > 0 ? `: ${notice.names.join(", ")}${notice.totalInvocations > 3 ? ", …" : ""}` : "";
      const noun = copy.interruptedToolNoun;
      const sealed = notice.sealedToolCalls > 0 ? ` (sealed ${notice.sealedToolCalls} ${noun}${notice.sealedToolCalls === 1 ? "" : "s"}${suffix})` : "";
      return `${copy.previousRunInterrupted}${sealed}`;
    }
    case "system_notice":
      return notice.noticeKind === "background_subagent_completion" ? copy.backgroundSubagentUpdated : copy.systemNotice;
  }
}

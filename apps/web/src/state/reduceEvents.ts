/**
 * Event application logic: wire events mutate UI state through the shared
 * transcript projection, with this module retaining only DOM-host state and
 * notice policy.
 */

import type { Event, FollowUpItem } from "@codepilot/core";
import { clearTransientProjectionRows, type ProjectionNoticeCopy, projectTranscriptIntoState, upsertSubagentRun } from "@codepilot/ui-kit";
import { getLocale, t } from "../i18n.js";
import type { PendingPermission, PendingQuestion } from "../protocol/client.js";
import type { AppState, SubagentRun } from "./reduceCore.js";
import { initialState } from "./reduceCore.js";
import type { Row } from "./rows.js";
import { webTranscriptProjection } from "./transcriptProjection.js";

export interface PendingPrompts {
  permissions: PendingPermission[];
  questions: PendingQuestion[];
}

export function pendingOf(state: AppState): PendingPrompts {
  return state.pending ?? { permissions: [], questions: [] };
}

/** Point `permission` / `question` at the oldest prompt of the session on
 * screen and derive the waiting status from them. `live` is false while a
 * session is being opened: its status then comes from the replayed history.
 * With no session open, never surface a parked prompt (switching workspace
 * mid-run must not pop the previous session's approval dialog). */
export function showPrompts(state: AppState, pending: PendingPrompts | undefined, live = true): AppState {
  const q = pending ?? { permissions: [], questions: [] };
  const mine = (sessionId: string): boolean => Boolean(state.sessionId) && sessionId === state.sessionId;
  const permissions = q.permissions.filter((p) => mine(p.sessionId));
  const permission = permissions[0];
  const question = q.questions.find((x) => mine(x.sessionId));
  const waiting = state.status === "waiting_permission" || state.status === "waiting_question";
  const status = permission ? "waiting_permission" : question ? "waiting_question" : live && waiting ? "thinking" : state.status;
  return { ...state, pending: q, permission, permissions, question, status };
}

function applySubagent(state: AppState, e: Extract<Event, { type: "subagent" }>): AppState {
  const runs = upsertSubagentRun(state.subagents?.[e.parentToolCallId] ?? [], e, {
    createRun: () => ({
      index: e.index,
      objective: e.objective,
      state: "running",
      view: initialState(state.cwd),
    }),
    projectInnerEvent: (run, inner) => ({
      ...run,
      view: applyEvent(run.view, inner),
    }),
  });
  return {
    ...state,
    subagents: { ...state.subagents, [e.parentToolCallId]: runs },
  };
}

let cachedNoticeLocale: string | undefined;
let cachedNoticeCopy: ProjectionNoticeCopy | undefined;

/** Structured projection notice copy in the active locale. Rebuilt when the
 * locale changes so a language switch also localizes later toasts. */
function webNoticeCopy(): ProjectionNoticeCopy {
  const locale = getLocale();
  if (cachedNoticeLocale === locale && cachedNoticeCopy) return cachedNoticeCopy;
  const copy: ProjectionNoticeCopy = {
    transientError: t("Connection hiccup, retrying"),
    providerCapabilityDegraded: t("Provider capability degraded"),
    switchedProvider: t("Switched provider"),
    verifyingContinuing: t("Verifying… continuing"),
    previousRunInterrupted: t("Previous run was interrupted — you can continue"),
    backgroundSubagentUpdated: t("Background sub-agent updated"),
    systemNotice: t("System notice"),
    mode: (mode) => t("mode → {mode}").replaceAll("{mode}", mode),
    model: (model) => t("model → {model}").replaceAll("{model}", model),
    goalRequest: (objective) => t("goal loop requested: {objective}").replaceAll("{objective}", objective),
    goalPrefix: t("goal"),
    editPrefix: t("editing"),
    interruptedToolNoun: t("interrupted tool call"),
    stopReasonMax: 160,
    // These are progress/control-plane facts already visible in the
    // transcript (or hidden completion wakes the agent reports in prose).
    // Turning every one into a transient toast over the window is noise.
    mutedNoticeKinds: ["system_notice", "edit_progress"],
    goalProgress: (notice) => {
      const cap = notice.maxRounds ? `/${notice.maxRounds}` : "";
      const status =
        notice.status === "running"
          ? t("running…")
          : notice.status === "completed"
            ? notice.reason
              ? t("completed — {reason}").replaceAll("{reason}", notice.reason)
              : t("completed")
            : notice.status === "blocked"
              ? notice.blockedReason
                ? t("blocked — {reason}").replaceAll("{reason}", notice.blockedReason)
                : t("blocked")
              : notice.reason
                ? t("round limit — {reason}").replaceAll("{reason}", notice.reason)
                : t("round limit");
      return t("Goal · round {round}{cap} · {status}")
        .replaceAll("{round}", String(notice.round))
        .replaceAll("{cap}", cap)
        .replaceAll("{status}", status);
    },
    editProgress: (notice) =>
      t("Editing {name} · {index}/{total}")
        .replaceAll("{name}", notice.name)
        .replaceAll("{index}", String(notice.index + 1))
        .replaceAll("{total}", String(notice.total)),
    interruptedRun: (notice) => {
      if (notice.sealedToolCalls <= 0) return t("Previous run was interrupted — you can continue");
      const noun = t("interrupted tool call");
      const names = notice.names.length > 0 ? `${notice.names.join(", ")}${notice.totalInvocations > 3 ? ", …" : ""}` : "";
      const sealed = names
        ? t(" (sealed {count} {noun}: {names})")
            .replaceAll("{count}", String(notice.sealedToolCalls))
            .replaceAll("{noun}", noun)
            .replaceAll("{names}", names)
        : t(" (sealed {count} {noun})")
            .replaceAll("{count}", String(notice.sealedToolCalls))
            .replaceAll("{noun}", noun);
      return `${t("Previous run was interrupted — you can continue")}${sealed}`;
    },
  };
  cachedNoticeLocale = locale;
  cachedNoticeCopy = copy;
  return copy;
}

function closeSubagentsForToolResult(state: AppState, e: Extract<Event, { type: "tool_result" }>): AppState["subagents"] {
  const runsForCall = state.subagents?.[e.toolCallId];
  if (!runsForCall?.some((r) => r.state === "running")) return state.subagents;
  return {
    ...state.subagents,
    [e.toolCallId]: runsForCall.map((r) => (r.state === "running" ? { ...r, state: (e.isError ? "failed" : "ok") as SubagentRun["state"] } : r)),
  };
}

/** Keep inbox ids whose user message has already been applied. */
export function mergeConsumedFollowUpIds(current: readonly string[] | undefined, incoming: readonly string[] | undefined): string[] | undefined {
  if (!incoming || incoming.length === 0) return current ? [...current] : undefined;
  if (!current || current.length === 0) return [...incoming];
  const seen = new Set(current);
  const next = [...current];
  for (const id of incoming) {
    if (seen.has(id)) continue;
    seen.add(id);
    next.push(id);
  }
  return next;
}

function withoutConsumedFollowUps(items: FollowUpItem[] | undefined, consumed: readonly string[] | undefined): FollowUpItem[] | undefined {
  if (!items || !consumed || consumed.length === 0) return items;
  const drop = new Set(consumed);
  return items.filter((item) => !drop.has(item.id));
}

function dropPendingSteer(pending: readonly string[] | undefined, text: string, fallbackFirst = false): string[] | undefined {
  if (!pending || pending.length === 0) return pending as string[] | undefined;
  const target = text.trim();
  let index = target ? pending.findIndex((item) => item.trim() === target) : -1;
  if (index < 0 && fallbackFirst) index = 0;
  if (index < 0) return pending as string[];
  const next = [...pending.slice(0, index), ...pending.slice(index + 1)];
  return next.length > 0 ? next : undefined;
}

export function applyEvent(state: AppState, e: Event, replay = false): AppState {
  if (e.type === "subagent") return applySubagent(state, e);

  // Plugin-UI lifecycle: frames are transient rendering facts — they never
  // persist, so `replay` never carries one, and the projection below has no
  // opinion on them. render/update upsert the newest frame wholesale (the
  // host never diffs), unrender drops the panel.
  if (e.type === "plugin_ui") {
    const key = `${e.plugin}/${e.panelId}`;
    if (e.op === "unrender") {
      if (!state.pluginUi?.[key]) return state;
      const next = { ...state.pluginUi };
      delete next[key];
      return {
        ...state,
        pluginUi: Object.keys(next).length > 0 ? next : undefined,
      };
    }
    if (!e.frame) return state;
    return {
      ...state,
      pluginUi: {
        ...state.pluginUi,
        [key]: {
          plugin: e.plugin,
          panelId: e.panelId,
          frame: e.frame as never,
        },
      },
    };
  }

  if (e.type === "request") {
    return {
      ...state,
      lastRequest: {
        durationMs: e.durationMs,
        ttftMs: e.ttftMs,
        inputTokens: e.inputTokens,
        outputTokens: e.outputTokens,
      },
      pendingRequest: { ttftMs: e.ttftMs, durationMs: e.durationMs },
    };
  }

  if (e.type === "compaction_diagnostic" && (e.background === true || e.state !== undefined || e.trigger === "precompute")) {
    if (replay) return state;
    return {
      ...state,
      backgroundCompaction: {
        inFlight: e.state === "started",
        ...(e.state !== undefined ? { state: e.state } : {}),
        reason: e.reason,
        ...(e.tokensBefore !== undefined ? { tokensBefore: e.tokensBefore } : {}),
        ...(e.tokensAfter !== undefined ? { tokensAfter: e.tokensAfter } : {}),
        ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}),
        ...(e.usage !== undefined ? { usage: e.usage } : {}),
        ...(e.model !== undefined ? { model: e.model } : {}),
        at: e.ts ?? Date.now(),
      },
    };
  }

  const hostProjection = projectTranscriptIntoState(state, e, webTranscriptProjection, webNoticeCopy(), {
    replay,
    platform: {
      requestStartedAt: state.requestStartedAt,
      pendingRequest: state.pendingRequest,
    },
  });
  if (!hostProjection) return state;

  const projected = hostProjection.projection;
  const next = hostProjection.state;
  if (e.type === "followup") {
    next.followUps = withoutConsumedFollowUps(next.followUps, state.consumedFollowUpIds);
    // A steer that missed the end of its turn is converted into a queued
    // follow-up; move it out of the pending-injection banner so it is shown
    // once, in its new lane.
    let pending = state.pendingSteers;
    for (const item of e.items) pending = dropPendingSteer(pending, item.text);
    next.pendingSteers = pending;
  }

  switch (e.type) {
    case "message": {
      const text = projected.message?.text ?? "";
      let pendingSteers = state.pendingSteers;
      if (e.role === "user" && e.inboxItemId) {
        next.consumedFollowUpIds = mergeConsumedFollowUpIds(state.consumedFollowUpIds, [e.inboxItemId]);
        next.followUps = withoutConsumedFollowUps(state.followUps, [e.inboxItemId]);
      }
      if (e.role === "user") {
        // Late steers converge to ordinary follow-up turns: their user event
        // arrives without the `steer` flag (usually with an inboxItemId), so
        // matching only steer-flagged events left the banner stuck forever.
        pendingSteers = dropPendingSteer(pendingSteers, text, e.steer === true);
      }
      if (e.role === "user" && e.steer) {
        next.notice = undefined;
      }
      next.pendingSteers = pendingSteers;
      if (e.role === "assistant") next.pendingRequest = undefined;
      break;
    }

    case "tool_result":
      next.subagents = closeSubagentsForToolResult(state, e);
      break;

    case "error":
      if (projected.error?.transient) {
        next.status = state.status === "idle" ? "thinking" : state.status;
      } else {
        next.status = e.recoverable ? state.status : "idle";
      }
      break;

    case "status":
      if (e.status === "running") {
        next.status = state.status === "waiting_permission" || state.status === "waiting_question" ? state.status : "thinking";
      } else if (e.status === "idle") {
        // Pending injections describe work for the run that just ended; a
        // late steer that was converted to a follow-up is visible in the
        // queue instead of remaining as a stale "after current step" chip.
        next.pendingSteers = undefined;
      }
      break;
  }

  const streamingOnly =
    e.type === "message_delta" ||
    e.type === "bash_output" ||
    e.type === "activity" ||
    e.type === "turn_budget" ||
    e.type === "edit_delta";
  if (!streamingOnly && next.rows !== state.rows) {
    next.rowsRevision = (state.rowsRevision ?? 0) + 1;
  }
  if (e.type === "permission_decision" && e.requestId) {
    const q = pendingOf(next);
    if (q.permissions.some((p) => p.requestId === e.requestId)) {
      return showPrompts(next, {
        ...q,
        permissions: q.permissions.filter((p) => p.requestId !== e.requestId),
      });
    }
  }
  return next;
}

/** Drop retry banners and recoverable rate-limit errors once the turn resumes or finishes. */
export function clearTransientRetryRows(rows: Row[]): Row[] {
  return clearTransientProjectionRows(rows, webTranscriptProjection);
}

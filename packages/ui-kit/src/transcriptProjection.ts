/**
 * Platform-independent transcript projection engine.
 *
 * The engine owns the event-fold control flow: message streaming, tool-call
 * pairing, retry cleanup, dedupe, and row ordering. Platforms own only row
 * materialization through the adapter — terminal rows and DOM rows can carry
 * different rendering metadata without forking the projection semantics.
 */

import type { Event, PlanStep } from "@codepilot/contracts";
export * from "./transcriptProjectionTypes.js";
export {
  clearTransientProjectionRows,
  isTransientRateLimitMessage,
} from "./transcriptRowOps.js";
export {
  addUsageInfo,
  applyProjectionStateEffect,
  domTranscriptProjectionPolicy,
  formatProjectionNotice,
  terminalTranscriptProjectionPolicy,
} from "./transcriptHost.js";
export type {
  ProjectionEffectCarrier,
  ProjectionNoticeCopy,
} from "./transcriptHost.js";

import { projectMessage, projectMessageDelta, projectToolResultIntoRows } from "./transcriptMessageProjection.js";
import {
  appendSkeleton,
  findLastSkeletonIndex,
  findLastToolIndex,
  isTransientRateLimitMessage,
  prepareRows,
  skeletonAt,
  writeSkeleton,
} from "./transcriptRowOps.js";
import type {
  GoalSkeleton,
  ProjectionStateEffect,
  SkeletonRowContext,
  ToolSkeleton,
  TranscriptProjectionAdapter,
  TranscriptProjectionResult,
  ProjectTranscriptOptions,
} from "./transcriptProjectionTypes.js";

function upsertPlanRow<R, P>(rows: R[], steps: PlanStep[], adapter: TranscriptProjectionAdapter<R, P>, context: SkeletonRowContext<P, R>): R[] {
  if (adapter.policy.planRows === "append") {
    return appendSkeleton(rows, { kind: "plan", steps }, adapter, context);
  }
  for (let i = rows.length - 1; i >= 0; i--) {
    const skeleton = skeletonAt(rows, i, adapter);
    if (skeleton?.kind !== "plan") continue;
    const done = skeleton.steps.length > 0 && skeleton.steps.every((step) => step.status !== "pending" && step.status !== "in_progress");
    if (done) break;
    return writeSkeleton(rows, i, { kind: "plan", steps }, adapter, context);
  }
  return appendSkeleton(rows, { kind: "plan", steps }, adapter, context);
}

function result<R>(
  rows: R[],
  at: number,
  effect: ProjectionStateEffect = {},
  extra: Partial<Extract<TranscriptProjectionResult<R>, { handled: true }>> = {},
): TranscriptProjectionResult<R> {
  return { handled: true, rows, at, effect, ...extra };
}

/**
 * Fold one wire event into canonical transcript rows. `subagent` remains a
 * host-composition event: its wrapper is recursive state composition rather
 * than a flat row update, so hosts project it outside this flat-row engine.
 */
export function projectTranscriptEvent<R, P>(
  rows: R[],
  event: Event,
  adapter: TranscriptProjectionAdapter<R, P>,
  options: ProjectTranscriptOptions<P> = {},
): TranscriptProjectionResult<R> {
  const at = options.at ?? event.ts ?? Date.now();
  const replay = options.replay === true;
  const context: SkeletonRowContext<P, R> = {
    at,
    event,
    replay,
    platform: options.platform,
  };

  switch (event.type) {
    case "message_delta":
    case "message":
    case "tool_call":
    case "permission_decision":
    case "tool_result":
    case "bash_output":
      return projectStreamAndToolEvent(rows, event, adapter, context, at, replay);

    case "plan":
    case "usage":
    case "compaction":
    case "token_budget_reset":
    case "branch_summary":
    case "team_message":
    case "attempt":
      return projectMarkerEvent(rows, event, adapter, context, at);

    case "retry":
    case "error":
    case "browser_direct":
    case "system_notice":
      return projectDiagnosticEvent(rows, event, adapter, context, at);

    case "activity":
    case "turn_budget":
    case "stop_continue":
    case "provider_capability_degraded":
    case "provider_failover":
    case "followup":
    case "mode":
    case "model":
    case "mode_request":
    case "goal_request":
    case "goal_progress":
    case "edit_delta":
    case "interrupted_run":
    case "status":
      return projectStateEvent(rows, event, adapter, context, at);

    case "content_replacement":
    case "context_injection":
      return result(rows, at);

    default:
      return { handled: false };
  }
}

function projectStreamAndToolEvent<R, P>(
  rows: R[],
  event: Event,
  adapter: TranscriptProjectionAdapter<R, P>,
  context: SkeletonRowContext<P, R>,
  at: number,
  replay: boolean,
): TranscriptProjectionResult<R> {
  switch (event.type) {
    case "message_delta": {
      const next = projectMessageDelta(rows, event, adapter, context);
      const textual = event.delta.type === "text" || event.delta.type === "reasoning";
      return result(next, at, textual ? { status: "thinking" } : {});
    }

    case "message": {
      const projected = projectMessage(rows, event, adapter, context);
      return result(
        projected.rows,
        at,
        {
          ...(event.model !== undefined
            ? {
                model: {
                  model: event.model,
                  ...((event as { providerId?: string | undefined }).providerId
                    ? {
                        providerId: (event as { providerId?: string | undefined }).providerId,
                      }
                    : {}),
                },
              }
            : {}),
        },
        { message: projected.message },
      );
    }

    case "tool_call": {
      if (event.name === "memory_write") {
        return result(rows, at, { status: "thinking" });
      }
      const existingIndex = findLastToolIndex(rows, event.id, adapter);
      if (existingIndex >= 0) {
        const existing = skeletonAt(rows, existingIndex, adapter);
        if (existing?.kind !== "tool" || existing.tool.input !== undefined) return result(rows, at);
        // A rejected/degraded invocation can publish its result before the
        // call row. The late call is still authoritative for input/display
        // metadata, but must not reopen the already-finished lifecycle state.
        // A streaming row, though, is still pre-execution: the seal moves it
        // into running and retires the input preview machinery.
        const enriched: ToolSkeleton = {
          ...existing.tool,
          name: event.name,
          input: event.input,
          startedAt: existing.tool.startedAt ?? at,
          inputStream: undefined,
          ...(existing.tool.status === "streaming" ? { status: "running" as const } : {}),
        };
        return result(writeSkeleton(rows, existingIndex, { kind: "tool", tool: enriched }, adapter, context), at);
      }
      const tool: ToolSkeleton = {
        id: event.id,
        name: event.name,
        input: event.input,
        status: "running",
        startedAt: at,
      };
      const next = appendSkeleton(prepareRows(rows, adapter, replay), { kind: "tool", tool }, adapter, context);
      return result(next, at, { status: "thinking" });
    }

    case "permission_decision": {
      if (!event.toolCallId) return result(rows, at);
      const index = findLastToolIndex(rows, event.toolCallId, adapter);
      if (index < 0) return result(rows, at);
      const skeleton = skeletonAt(rows, index, adapter);
      if (skeleton?.kind !== "tool") return result(rows, at);
      const tool: ToolSkeleton = {
        ...skeleton.tool,
        permission: {
          decision: event.decision,
          source: event.source,
          scope: event.scope,
          ...(event.reason ? { reason: event.reason } : {}),
        },
      };
      return result(writeSkeleton(rows, index, { kind: "tool", tool }, adapter, context), at);
    }

    case "tool_result": {
      if (event.name === "memory_write") return result(rows, at);
      const projected = projectToolResultIntoRows(prepareRows(rows, adapter, replay), event, adapter, context);
      return result(projected.rows, at, {}, { toolResult: projected.tool });
    }

    case "bash_output": {
      const index = findLastToolIndex(rows, event.toolCallId, adapter);
      if (index < 0) return result(rows, at);
      const skeleton = skeletonAt(rows, index, adapter);
      if (skeleton?.kind !== "tool" || skeleton.tool.status !== "running") return result(rows, at);
      const tool: ToolSkeleton = {
        ...skeleton.tool,
        liveOutput: { tail: event.tail, truncated: event.truncated },
      };
      return result(writeSkeleton(rows, index, { kind: "tool", tool }, adapter, context), at);
    }
    default:
      return { handled: false };
  }
}

function projectMarkerEvent<R, P>(
  rows: R[],
  event: Event,
  adapter: TranscriptProjectionAdapter<R, P>,
  context: SkeletonRowContext<P, R>,
  at: number,
): TranscriptProjectionResult<R> {
  switch (event.type) {
    case "plan":
      return result(upsertPlanRow(rows, event.steps, adapter, context), at, {
        plan: event.steps,
      });

    case "usage":
      return result(appendSkeleton(rows, { kind: "usage", usage: event.usage }, adapter, context), at, { usageDelta: event.usage });

    case "compaction": {
      const skeleton = {
        kind: "compaction" as const,
        summary: event.summary,
        foldKind: event.kind,
        ...(event.level ? { level: event.level } : {}),
        ...(event.rungs ? { rungs: event.rungs } : {}),
        ...(event.summaryFailure ? { summaryFailure: event.summaryFailure } : {}),
      };
      // A fold pass re-persists the previous summary with the same text, and a
      // reconnect can deliver that event again. One summary is one row: refresh
      // the existing marker instead of appending a second "compacted" divider.
      const existingIndex = findLastSkeletonIndex(rows, adapter, (candidate) => candidate.kind === "compaction" && candidate.summary === event.summary);
      if (existingIndex >= 0) {
        const previous = rows[existingIndex];
        const previousAt =
          previous !== undefined &&
          typeof previous === "object" &&
          previous !== null &&
          "at" in previous &&
          typeof (previous as { at: unknown }).at === "number"
            ? (previous as { at: number }).at
            : at;
        return result(writeSkeleton(rows, existingIndex, skeleton, adapter, context, previousAt), at);
      }
      return result(appendSkeleton(rows, skeleton, adapter, context), at);
    }

    case "token_budget_reset":
      return result(
        appendSkeleton(
          rows,
          {
            kind: "compaction",
            summary: event.message,
            level: event.level,
            rungs: event.rungs,
          },
          adapter,
          context,
        ),
        at,
      );

    case "branch_summary":
      return result(appendSkeleton(rows, { kind: "branch_summary", summary: event.summary }, adapter, context), at);

    case "team_message":
      return result(
        appendSkeleton(
          rows,
          {
            kind: "team",
            team: {
              from: event.from,
              to: event.to,
              text: event.content,
              ...(event.kind !== undefined ? { kind: event.kind } : {}),
            },
          },
          adapter,
          context,
          event.timestamp,
        ),
        at,
      );

    case "attempt":
      return result(appendSkeleton(rows, { kind: "attempt", attempt: event }, adapter, context, event.ts ?? at), at);
    default:
      return { handled: false };
  }
}

function projectDiagnosticEvent<R, P>(
  rows: R[],
  event: Event,
  adapter: TranscriptProjectionAdapter<R, P>,
  context: SkeletonRowContext<P, R>,
  at: number,
): TranscriptProjectionResult<R> {
  switch (event.type) {
    case "retry": {
      const discardMessageId = event.discardMessageId;
      const discardTools = new Set(event.discardToolCallIds ?? []);
      const filtered = rows.filter((row) => {
        const skeleton = adapter.toSkeleton(row);
        if (skeleton?.kind === "message" && discardMessageId !== undefined && skeleton.message.id === discardMessageId) {
          return false;
        }
        return !(skeleton?.kind === "tool" && discardTools.has(skeleton.tool.id));
      });
      while (filtered.length > 0) {
        const skeleton = adapter.toSkeleton(filtered[filtered.length - 1]!);
        if (skeleton?.kind !== "retry") break;
        filtered.pop();
      }
      const retry = {
        attempt: event.attempt,
        maxAttempts: event.maxAttempts,
        delayMs: event.delayMs,
        reason: event.reason,
      };
      return result(appendSkeleton(filtered, { kind: "retry", retry }, adapter, context), at, { status: "thinking" });
    }

    case "error": {
      const transient = event.recoverable && isTransientRateLimitMessage(event.message);
      if (transient && adapter.policy.transientError === "notice") {
        return result(
          rows,
          at,
          {},
          {
            notice: { kind: "transient_error" },
            error: {
              message: event.message,
              recoverable: event.recoverable,
              transient,
              ...(event.recoveryHint ? { recoveryHint: event.recoveryHint } : {}),
            },
          },
        );
      }
      return result(
        appendSkeleton(
          rows,
          {
            kind: "error",
            message: event.message,
            recoverable: event.recoverable,
            ...(event.recoveryHint ? { recoveryHint: event.recoveryHint } : {}),
          },
          adapter,
          context,
        ),
        at,
        {},
        {
          error: {
            message: event.message,
            recoverable: event.recoverable,
            transient,
            ...(event.recoveryHint ? { recoveryHint: event.recoveryHint } : {}),
          },
        },
      );
    }

    case "browser_direct": {
      const duplicate = rows.some((row) => {
        const skeleton = adapter.toSkeleton(row);
        return skeleton?.kind === "browser_direct" && event.id !== undefined && (skeleton as { id?: string | undefined }).id === event.id;
      });
      if (duplicate) return result(rows, at);
      return result(
        appendSkeleton(
          rows,
          {
            kind: "browser_direct",
            id: event.id,
            command: event.command,
            output: event.output,
            ok: event.ok,
          },
          adapter,
          context,
        ),
        at,
      );
    }

    case "system_notice": {
      if (adapter.policy.ignoredSystemNoticeKinds?.includes(event.kind)) return result(rows, at);
      const duplicate = rows.some((row) => {
        const skeleton = adapter.toSkeleton(row);
        return skeleton?.kind === "system_notice" && skeleton.id === event.id;
      });
      if (duplicate) return result(rows, at);
      return result(
        appendSkeleton(
          rows,
          {
            kind: "system_notice",
            id: event.id,
            noticeKind: event.kind,
            text: event.text,
            ...(event.mediaKind !== undefined ? { mediaKind: event.mediaKind } : {}),
            ...(event.mediaPaths !== undefined ? { mediaPaths: event.mediaPaths } : {}),
            ...(event.mediaWidth !== undefined ? { mediaWidth: event.mediaWidth } : {}),
            ...(event.mediaHeight !== undefined ? { mediaHeight: event.mediaHeight } : {}),
          },
          adapter,
          context,
        ),
        at,
        {},
        { notice: { kind: "system_notice", noticeKind: event.kind } },
      );
    }
    default:
      return { handled: false };
  }
}

function projectStateEvent<R, P>(
  rows: R[],
  event: Event,
  adapter: TranscriptProjectionAdapter<R, P>,
  context: SkeletonRowContext<P, R>,
  at: number,
): TranscriptProjectionResult<R> {
  switch (event.type) {
    case "activity": {
      const tools = event.tools?.filter((name) => name !== "memory_write");
      return result(rows, at, {
        activity: {
          phase: event.phase,
          since: event.since,
          ...(tools && tools.length > 0 ? { tools } : {}),
        },
        ...(event.phase === "model" ? { requestStartedAt: event.since } : {}),
      });
    }

    case "turn_budget":
      return result(rows, at, {
        turnBudget: {
          turn: event.turn,
          windDownAt: event.windDownAt,
          maxTurns: event.maxTurns,
          stalledTurns: event.stalledTurns,
          ...(event.warning ? { warning: true } : {}),
        },
      });

    case "stop_continue":
      return result(
        rows,
        at,
        { status: "thinking" },
        {
          notice: {
            kind: "stop_continue",
            count: event.count,
            cap: event.cap,
            reason: event.reason,
          },
        },
      );

    case "provider_capability_degraded":
      return result(
        rows,
        at,
        {},
        {
          notice: {
            kind: "provider_capability_degraded",
            detail: event.detail,
          },
        },
      );

    case "provider_failover":
      return result(
        rows,
        at,
        {},
        {
          notice: {
            kind: "provider_failover",
            from: event.from,
            to: event.to,
            failureKind: event.failureKind,
          },
        },
      );

    case "followup":
      return result(rows, at, { followUps: event.items });

    case "mode": {
      const next = appendSkeleton(rows, { kind: "mode", mode: event.mode }, adapter, context);
      return result(next, at, { agentMode: event.mode }, { notice: { kind: "mode", mode: event.mode } });
    }

    case "model":
      return result(
        rows,
        at,
        {
          model: {
            model: event.model,
            ...(event.providerId ? { providerId: event.providerId } : {}),
          },
        },
        adapter.policy.modelNotice
          ? {
              notice: {
                kind: "model",
                model: event.model,
                ...(event.providerId ? { providerId: event.providerId } : {}),
              },
            }
          : {},
      );

    case "mode_request":
      return result(rows, at, adapter.policy.mirrorModeRequest ? { agentMode: event.mode } : {});

    case "goal_request":
      return result(rows, at, {}, { notice: { kind: "goal_request", objective: event.objective } });

    case "goal_progress": {
      let next = rows;
      if (adapter.policy.goalProgressRow) {
        const detail =
          event.status === "completed"
            ? event.reason
            : event.status === "blocked"
              ? (event.blockedReason ?? event.reason)
              : event.status === "round_limit"
                ? event.reason
                : undefined;
        const goal: GoalSkeleton = {
          round: event.round,
          ...(event.maxRounds !== undefined ? { maxRounds: event.maxRounds } : {}),
          status: event.status,
          ...(detail !== undefined ? { detail } : {}),
        };
        const index = findLastSkeletonIndex(rows, adapter, (skeleton) => skeleton.kind === "goal" && skeleton.goal.status === "running");
        next =
          index >= 0 ? writeSkeleton(rows, index, { kind: "goal", goal }, adapter, context) : appendSkeleton(rows, { kind: "goal", goal }, adapter, context);
      }
      return result(
        next,
        at,
        {},
        {
          notice: {
            kind: "goal_progress",
            round: event.round,
            ...(event.maxRounds !== undefined ? { maxRounds: event.maxRounds } : {}),
            status: event.status,
            ...(event.reason !== undefined ? { reason: event.reason } : {}),
            ...(event.blockedReason !== undefined ? { blockedReason: event.blockedReason } : {}),
          },
        },
      );
    }

    case "edit_delta": {
      if (event.total <= 1) return result(rows, at);
      return result(
        rows,
        at,
        {},
        {
          notice: {
            kind: "edit_progress",
            path: event.path,
            index: event.index,
            total: event.total,
          },
        },
      );
    }

    case "interrupted_run": {
      const allNames = [...(event.sealedTools ?? []).map((tool) => tool.name), ...(event.sealedNestedInvocations ?? []).map((row) => row.name)];
      const shown = [...new Set(allNames)].slice(0, 3);
      return result(
        rows,
        at,
        {},
        {
          notice: {
            kind: "interrupted_run",
            sealedToolCalls: event.sealedToolCalls,
            names: shown,
            totalInvocations: allNames.length,
          },
        },
      );
    }

    case "status": {
      const next = event.status === "idle" ? rows.filter((row) => adapter.toSkeleton(row)?.kind !== "retry") : rows;
      return result(next, at, {
        rawStatus: event.status,
        ...(event.status === "idle" ? { status: "idle", clearActivity: true, clearTurnBudget: true } : {}),
        ...(event.status === "compacting" ? { status: "compacting" } : {}),
        ...(event.status === "waiting_permission" ? { status: "waiting_permission" } : {}),
      });
    }
    default:
      return { handled: false };
  }
}

/** Structural reverse decoder from host transcript rows to canonical skeletons. */

import type {
  CompactionRungTrace,
  CompactionSummaryFailure,
  CompactionTranscriptLevel,
  Event,
  PlanStep,
  UsageInfo,
} from "@codepilot/contracts";
import type {
  GoalSkeleton,
  MessageSkeleton,
  RetrySkeleton,
  TeamSkeleton,
  ToolSkeleton,
  TranscriptRowSkeleton,
} from "./transcriptProjectionTypes.js";

/** Broad structural input accepted by the reverse decoder. Every field is
 * optional at the type level because each host row union carries only the
 * variants relevant to its rendering model. */
export interface TranscriptRowShape {
  kind: string;
  id?: string;
  text?: string;
  steer?: boolean;
  msg?: MessageSkeleton;
  message?: MessageSkeleton | string;
  recoverable?: boolean;
  recoveryHint?: string;
  tool?: Omit<ToolSkeleton, "input"> & { input?: unknown; resultText?: string };
  steps?: PlanStep[];
  plan?: PlanStep[];
  usage?: UsageInfo;
  summary?: string;
  foldKind?: "summary" | "micro-fold";
  level?: CompactionTranscriptLevel;
  rungs?: CompactionRungTrace[];
  summaryFailure?: CompactionSummaryFailure;
  mode?: string;
  noticeKind?: string;
  team?: TeamSkeleton;
  from?: string;
  to?: string;
  msgKind?: TeamSkeleton["kind"];
  retry?: RetrySkeleton;
  attempt?: number | Extract<Event, { type: "attempt" }>;
  maxAttempts?: number;
  delayMs?: number;
  reason?: string;
  goal?: GoalSkeleton;
  round?: number;
  maxRounds?: number;
  status?: GoalSkeleton["status"];
  detail?: string;
}

function sanitizeMessage(message: MessageSkeleton): MessageSkeleton {
  return {
    id: message.id,
    role: message.role,
    text: message.text,
    reasoning: message.reasoning,
    streaming: message.streaming,
    model: message.model,
    steer: message.steer,
    images: message.images,
    files: message.files,
  };
}

function messageFromShape(row: TranscriptRowShape): MessageSkeleton | undefined {
  if (row.msg) return sanitizeMessage(row.msg);
  if (typeof row.message === "object") return sanitizeMessage(row.message);
  if (row.kind === "user" && row.id !== undefined) {
    return {
      id: row.id,
      role: "user",
      text: row.text ?? "",
      streaming: false,
      ...(row.steer ? { steer: true } : {}),
    };
  }
  return undefined;
}

function toolFromShape(tool: TranscriptRowShape["tool"]): ToolSkeleton | undefined {
  if (!tool) return undefined;
  return {
    id: tool.id,
    name: tool.name,
    input: tool.input,
    status: tool.status,
    result: tool.result ?? tool.resultText,
    artifactRef: tool.artifactRef,
    images: tool.images,
    liveOutput: tool.liveOutput,
    startedAt: tool.startedAt,
    finishedAt: tool.finishedAt,
    permission: tool.permission,
    inputStream: tool.inputStream,
  };
}

/** Decode the canonical skeleton carried by a host row. Aliases are deliberate:
 * terminal rows may flatten small payloads (`retry`, `goal`, `team`) and split
 * user/assistant message rows, while DOM rows keep nested canonical payloads. */
export function transcriptSkeletonFromRowShape(
  row: TranscriptRowShape,
): TranscriptRowSkeleton | undefined {
  switch (row.kind) {
    case "user":
    case "assistant":
    case "message": {
      const message = messageFromShape(row);
      return message ? { kind: "message", message } : undefined;
    }
    case "tool": {
      const tool = toolFromShape(row.tool);
      return tool ? { kind: "tool", tool } : undefined;
    }
    case "plan": {
      const steps = row.steps ?? row.plan;
      return steps ? { kind: "plan", steps } : undefined;
    }
    case "usage":
      return row.usage ? { kind: "usage", usage: row.usage } : undefined;
    case "compaction":
      return row.summary !== undefined
        ? {
            kind: "compaction",
            summary: row.summary,
            foldKind: row.foldKind,
            ...(row.level ? { level: row.level } : {}),
            ...(row.rungs ? { rungs: row.rungs } : {}),
            ...(row.summaryFailure ? { summaryFailure: row.summaryFailure } : {}),
          }
        : undefined;
    case "branch_summary":
      return row.summary !== undefined ? { kind: "branch_summary", summary: row.summary } : undefined;
    case "error":
      return typeof row.message === "string" && row.recoverable !== undefined
        ? { kind: "error", message: row.message, recoverable: row.recoverable, ...(row.recoveryHint ? { recoveryHint: row.recoveryHint } : {}) }
        : undefined;
    case "mode":
      return row.mode !== undefined ? { kind: "mode", mode: row.mode } : undefined;
    case "system":
      return row.text !== undefined ? { kind: "system", text: row.text } : undefined;
    case "system_notice":
      return row.id !== undefined && row.noticeKind !== undefined && row.text !== undefined
        ? { kind: "system_notice", id: row.id, noticeKind: row.noticeKind, text: row.text }
        : undefined;
    case "team": {
      const team = row.team ?? (
        row.from !== undefined && row.to !== undefined && row.text !== undefined
          ? { from: row.from, to: row.to, text: row.text, kind: row.msgKind }
          : undefined
      );
      return team
        ? {
            kind: "team",
            team: { from: team.from, to: team.to, text: team.text, kind: team.kind },
          }
        : undefined;
    }
    case "retry": {
      const retry = row.retry ?? (
        typeof row.attempt === "number" &&
        row.maxAttempts !== undefined &&
        row.delayMs !== undefined &&
        row.reason !== undefined
          ? {
              attempt: row.attempt,
              maxAttempts: row.maxAttempts,
              delayMs: row.delayMs,
              reason: row.reason,
            }
          : undefined
      );
      return retry ? { kind: "retry", retry } : undefined;
    }
    case "attempt":
      return row.attempt !== undefined && typeof row.attempt !== "number"
        ? { kind: "attempt", attempt: row.attempt }
        : undefined;
    case "goal": {
      const goal = row.goal ?? (
        row.round !== undefined && row.status !== undefined
          ? {
              round: row.round,
              maxRounds: row.maxRounds,
              status: row.status,
              detail: row.detail,
            }
          : undefined
      );
      return goal ? { kind: "goal", goal } : undefined;
    }
    default:
      return undefined;
  }
}

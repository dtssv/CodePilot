/** Plain host-row materialization for canonical transcript skeletons. Rows that
 * need platform enrichment (messages and tools) stay in the host adapters. */

import type { CompactionRungTrace, CompactionSummaryFailure, CompactionTranscriptLevel, Event, PlanStep, UsageInfo } from "@codepilot/contracts";
import type { TeamSkeleton, TranscriptRowSkeleton } from "./transcriptProjectionTypes.js";

type AttemptEvent = Extract<Event, { type: "attempt" }>;

export type DomPlainTranscriptRow =
  | { kind: "plan"; at: number; steps: PlanStep[] }
  | { kind: "usage"; at: number; usage: UsageInfo }
  | {
      kind: "compaction";
      at: number;
      summary: string;
      foldKind?: "summary" | "micro-fold" | undefined;
      level?: CompactionTranscriptLevel | undefined;
      rungs?: CompactionRungTrace[] | undefined;
      summaryFailure?: CompactionSummaryFailure | undefined;
    }
  | {
      kind: "error";
      at: number;
      message: string;
      recoverable: boolean;
      recoveryHint?: string | undefined;
    }
  | { kind: "mode"; at: number; mode: string }
  | {
      kind: "system_notice";
      at: number;
      id: string;
      noticeKind: string;
      text: string;
      mediaKind?: "image" | "video" | undefined;
      mediaPaths?: string[] | undefined;
      mediaWidth?: number | undefined;
      mediaHeight?: number | undefined;
    }
  | {
      kind: "browser_direct";
      at: number;
      command: string;
      output: string;
      ok: boolean;
    }
  | {
      kind: "team";
      at: number;
      team: {
        from: string;
        to: string;
        text: string;
        kind: NonNullable<TeamSkeleton["kind"]>;
        at: number;
      };
    }
  | {
      kind: "retry";
      at: number;
      retry: {
        attempt: number;
        maxAttempts: number;
        delayMs: number;
        reason: string;
      };
    }
  | { kind: "attempt"; at: number; attempt: AttemptEvent };

export function materializeDomPlainTranscriptRow(skeleton: TranscriptRowSkeleton, at: number): DomPlainTranscriptRow | undefined {
  switch (skeleton.kind) {
    case "plan":
      return { kind: "plan", at, steps: skeleton.steps };
    case "usage":
      return { kind: "usage", at, usage: skeleton.usage };
    case "compaction":
      return {
        kind: "compaction",
        at,
        summary: skeleton.summary,
        foldKind: skeleton.foldKind,
        ...(skeleton.level ? { level: skeleton.level } : {}),
        ...(skeleton.rungs ? { rungs: skeleton.rungs } : {}),
        ...(skeleton.summaryFailure ? { summaryFailure: skeleton.summaryFailure } : {}),
      };
    case "error":
      return {
        kind: "error",
        at,
        message: skeleton.message,
        recoverable: skeleton.recoverable,
        ...(skeleton.recoveryHint ? { recoveryHint: skeleton.recoveryHint } : {}),
      };
    case "mode":
      return { kind: "mode", at, mode: skeleton.mode };
    case "system_notice":
      return {
        kind: "system_notice",
        at,
        id: skeleton.id,
        noticeKind: skeleton.noticeKind,
        text: skeleton.text,
        ...(skeleton.mediaKind !== undefined ? { mediaKind: skeleton.mediaKind } : {}),
        ...(skeleton.mediaPaths !== undefined ? { mediaPaths: skeleton.mediaPaths } : {}),
        ...(skeleton.mediaWidth !== undefined ? { mediaWidth: skeleton.mediaWidth } : {}),
        ...(skeleton.mediaHeight !== undefined ? { mediaHeight: skeleton.mediaHeight } : {}),
      };
    case "browser_direct":
      return {
        kind: "browser_direct",
        at,
        command: skeleton.command,
        output: skeleton.output,
        ok: skeleton.ok,
      };
    case "team":
      return {
        kind: "team",
        at,
        team: { ...skeleton.team, kind: skeleton.team.kind ?? "msg", at },
      };
    case "retry":
      return { kind: "retry", at, retry: skeleton.retry };
    case "attempt":
      return { kind: "attempt", at, attempt: skeleton.attempt };
    default:
      return undefined;
  }
}

export type TerminalPlainTranscriptRow =
  | { kind: "plan"; plan: PlanStep[]; at: number }
  | { kind: "usage"; usage: UsageInfo; at: number }
  | {
      kind: "compaction";
      summary: string;
      foldKind?: "summary" | "micro-fold" | undefined;
      level?: CompactionTranscriptLevel | undefined;
      rungs?: CompactionRungTrace[] | undefined;
      summaryFailure?: CompactionSummaryFailure | undefined;
      at: number;
    }
  | { kind: "branch_summary"; summary: string; at: number }
  | {
      kind: "error";
      message: string;
      recoverable: boolean;
      at: number;
      recoveryHint?: string | undefined;
    }
  | { kind: "system"; text: string; at: number }
  | {
      kind: "system_notice";
      id: string;
      noticeKind: string;
      text: string;
      at: number;
      mediaKind?: "image" | "video" | undefined;
    }
  | {
      kind: "goal";
      round: number;
      maxRounds?: number | undefined;
      status: "running" | "completed" | "blocked" | "round_limit";
      detail?: string | undefined;
      at: number;
    }
  | {
      kind: "retry";
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      reason: string;
      at: number;
    }
  | { kind: "attempt"; attempt: AttemptEvent; at: number }
  | {
      kind: "team";
      from: string;
      to: string;
      text: string;
      msgKind: Exclude<NonNullable<TeamSkeleton["kind"]>, "msg"> | undefined;
      at: number;
    };

export function materializeTerminalPlainTranscriptRow(skeleton: TranscriptRowSkeleton, at: number): TerminalPlainTranscriptRow | undefined {
  switch (skeleton.kind) {
    case "plan":
      return { kind: "plan", plan: skeleton.steps, at };
    case "usage":
      return { kind: "usage", usage: skeleton.usage, at };
    case "compaction":
      return {
        kind: "compaction",
        summary: skeleton.summary,
        foldKind: skeleton.foldKind,
        ...(skeleton.level ? { level: skeleton.level } : {}),
        ...(skeleton.rungs ? { rungs: skeleton.rungs } : {}),
        ...(skeleton.summaryFailure ? { summaryFailure: skeleton.summaryFailure } : {}),
        at,
      };
    case "branch_summary":
      return { kind: "branch_summary", summary: skeleton.summary, at };
    case "error":
      return {
        kind: "error",
        message: skeleton.message,
        recoverable: skeleton.recoverable,
        at,
        ...(skeleton.recoveryHint ? { recoveryHint: skeleton.recoveryHint } : {}),
      };
    case "system":
      return { kind: "system", text: skeleton.text, at };
    case "system_notice":
      return {
        kind: "system_notice",
        id: skeleton.id,
        noticeKind: skeleton.noticeKind,
        text: skeleton.text,
        at,
        ...(skeleton.mediaKind !== undefined ? { mediaKind: skeleton.mediaKind } : {}),
      };
    case "team":
      return {
        kind: "team",
        from: skeleton.team.from,
        to: skeleton.team.to,
        text: skeleton.team.text,
        msgKind: skeleton.team.kind === "msg" ? undefined : skeleton.team.kind,
        at,
      };
    case "retry":
      return {
        kind: "retry",
        attempt: skeleton.retry.attempt,
        maxAttempts: skeleton.retry.maxAttempts,
        delayMs: skeleton.retry.delayMs,
        reason: skeleton.retry.reason,
        at,
      };
    case "attempt":
      return { kind: "attempt", attempt: skeleton.attempt, at };
    case "goal":
      return {
        kind: "goal",
        round: skeleton.goal.round,
        ...(skeleton.goal.maxRounds !== undefined ? { maxRounds: skeleton.goal.maxRounds } : {}),
        status: skeleton.goal.status,
        ...(skeleton.goal.detail !== undefined ? { detail: skeleton.goal.detail } : {}),
        at,
      };
    default:
      return undefined;
  }
}

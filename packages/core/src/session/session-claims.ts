// Durable-execution claim helpers over the existing JSONL status stream.
//
 // Claims already ride `status:running` (open/update) and clear on claim-less
 // `idle`. These helpers list suspended tails, derive a resume budget from
 // fingerprint seal history, and seal orphaned in-flight sessions — without
 // new claim fields or auto-resuming the agent.

import { readFile } from "node:fs/promises";
import { foldSessionProjection, type SessionProjection } from "@codepilot/session-store/projection.js";
import type { ToolErrorInfo } from "@codepilot/contracts/blocks.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event, ExecutionClaim } from "@codepilot/contracts/events.js";
import { scanSessionsDir, SESSIONS_DIR } from "@codepilot/session-store/paths.js";
import { flattenToolInvocationEvents } from "@codepilot/session-store/invocationLedger.js";
import type { ReconcileSummary } from "./sessionFactory.js";

type SuspendedClaim = {
  sessionId: string;
  cwd: string;
  lastStatus: "running" | "waiting_permission";
  /** Last claim-bearing status in the file, when one was recorded. */
  claim?: ExecutionClaim;
};

const DEFAULT_RESUME_WINDOW_MS = 10 * 60_000;

/** Full JSONL scan — does not open a Session or seal. */
async function listSuspendedClaims(opts?: {
  cwd?: string;
}): Promise<SuspendedClaim[]> {
  const candidates = await suspendedSessionsFullScan();
  if (!opts?.cwd) return candidates;
  const want = opts.cwd;
  return candidates.filter((c) => c.cwd === want);
}

/**
 * Resume budget without a separate counter column: count idle seals whose
 * preceding claim.fingerprint matches, inside `windowMs`.
 */
export function countResume(
  events: readonly Event[],
  fingerprint: string | undefined,
  opts?: { windowMs?: number; now?: number },
): number {
  if (!fingerprint) return 0;
  const windowMs = opts?.windowMs ?? DEFAULT_RESUME_WINDOW_MS;
  const now = opts?.now ?? Date.now();
  let n = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type !== "status" || e.status !== "idle") continue;
    for (let j = i - 1; j >= 0; j--) {
      const prev = events[j]!;
      if (prev.type !== "status") continue;
      if (prev.status === "idle") break;
      if (prev.claim?.fingerprint === fingerprint) {
        const started = prev.claim.startedAt;
        if (now - started <= windowMs) n += 1;
      }
      break;
    }
  }
  return n;
}

/**
 * Seal-only sweep for suspended sessions that should not be auto-woken.
 * Reuses {@link recoverSuspendedSessions} (append idle + orphan tool_result);
 * never calls resumeInterrupted / runAgent.
 */
async function releaseOrphanedChildClaims(opts?: {
  config?: CodepilotConfig;
}): Promise<ReconcileSummary> {
  // Dynamic import avoids a sessionFactory ↔ persist ↔ claims cycle.
  const { recoverSuspendedSessions } = await import("./sessionFactory.js");
  return recoverSuspendedSessions({ config: opts?.config });
}

interface NestedInvocationCheckpointItem {
  id: string;
  name: string;
  parentToolCallId?: string;
  /** Sub-agent session scope for relayed invocations; undefined = main session. */
  subagentSessionId?: string;
}

interface ToolCallCheckpointSummary {
  /** Tool calls from the interrupted turn that already have a non-interrupted result (skip). */
  completed: Array<{ id: string; name: string }>;
  /** Tool calls interrupted mid-flight whose replay policy is "safe" (safe to re-run). */
  replaySafe: Array<{ id: string; name: string }>;
  /** Tool calls interrupted mid-flight with side-effect risk (verify on-disk state first). */
  needsVerify: Array<{ id: string; name: string }>;
  /** Nested or sub-agent invocations known to have completed successfully. */
  nestedCompleted: NestedInvocationCheckpointItem[];
  /** Nested or sub-agent interrupted invocations that are safe to re-run. */
  nestedReplaySafe: NestedInvocationCheckpointItem[];
  /** Nested or sub-agent invocations whose outcome/side effects require verification. */
  nestedNeedsVerify: NestedInvocationCheckpointItem[];
}

import type { ToolReplayPolicy } from "@codepilot/toolkernel/types.js";

/** Extract per-tool-call checkpoint facts from the last assistant tool batch in `events`. */
export function summarizeInterruptedToolCheckpoint(
  events: readonly Event[],
  resolveReplayPolicy?: (toolName: string) => ToolReplayPolicy | undefined,
): ToolCallCheckpointSummary {
  const completed: Array<{ id: string; name: string }> = [];
  const replaySafe: Array<{ id: string; name: string }> = [];
  const needsVerify: Array<{ id: string; name: string }> = [];
  const nestedCompleted: NestedInvocationCheckpointItem[] = [];
  const nestedReplaySafe: NestedInvocationCheckpointItem[] = [];
  const nestedNeedsVerify: NestedInvocationCheckpointItem[] = [];

  // Find the last user message so we only inspect the interrupted turn.
  let startIdx = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "message" && e.role === "user") {
      startIdx = i + 1;
      break;
    }
  }

  const results = new Map<string, { content: string; isError?: boolean }>();
  const started = new Set<string>();
  const calls: Array<{ id: string; name: string }> = [];
  for (let i = startIdx; i < events.length; i++) {
    const e = events[i]!;
    if (e.type === "message" && e.role === "assistant" && Array.isArray(e.content)) {
      for (const b of e.content) {
        if (b.type === "tool_use") calls.push({ id: b.id, name: b.name });
      }
    } else if (e.type === "tool_started") {
      started.add(e.toolCallId);
    } else if (e.type === "tool_result") {
      results.set(e.toolCallId, { content: e.content, isError: e.isError });
    }
  }

  for (const c of calls) {
    const res = results.get(c.id);
    if (!res) {
      // No result recorded: classify via tool replay policy when available.
      const policy = resolveReplayPolicy?.(c.name);
      if (policy === "safe" || !started.has(c.id)) {
        if (policy === "safe") replaySafe.push(c);
        else needsVerify.push(c);
      } else {
        needsVerify.push(c);
      }
      continue;
    }
    const isInterruptedStub =
      res.isError === true &&
      (res.content.includes("interrupted") || res.content.includes("never started"));
    if (isInterruptedStub) {
      // Prefer structured replay policy from the tool registry; fall back to
      // legacy sealed-stub marker when no resolver is supplied.
      const policy = resolveReplayPolicy?.(c.name);
      if (policy === "safe" || (policy === undefined && res.content.includes("safe to re-run"))) {
        replaySafe.push(c);
      } else {
        needsVerify.push(c);
      }
    } else {
      completed.push(c);
    }
  }

  const nestedRows = new Map<string, {
    id: string;
    name: string;
    parentToolCallId?: string;
    subagentSessionId?: string;
    started: boolean;
    finished: boolean;
    ok?: boolean;
    error?: ToolErrorInfo;
  }>();
  const flat = flattenToolInvocationEvents(events);
  let nestedStartIdx = 0;
  for (let i = flat.length - 1; i >= 0; i--) {
    const row = flat[i]!;
    if (row.relayDepth === 0 && row.event.type === "message" && row.event.role === "user") {
      nestedStartIdx = i + 1;
      break;
    }
  }
  for (let i = nestedStartIdx; i < flat.length; i++) {
    const row = flat[i]!;
    const e = row.event;
    if (e.type !== "tool_invocation") continue;
    const subagentSessionId = row.subagentSessionId;
    if (!e.parentToolCallId && !subagentSessionId) continue;
    const key = `${subagentSessionId ?? "main"}:${e.parentToolCallId ?? "root"}:${e.invocationId}`;
    const existing = nestedRows.get(key) ?? {
      id: e.invocationId,
      name: e.name,
      ...(e.parentToolCallId ? { parentToolCallId: e.parentToolCallId } : {}),
      ...(subagentSessionId ? { subagentSessionId } : {}),
      started: false,
      finished: false,
    };
    existing.name = e.name;
    if (e.parentToolCallId && !existing.parentToolCallId) existing.parentToolCallId = e.parentToolCallId;
    if (subagentSessionId && !existing.subagentSessionId) existing.subagentSessionId = subagentSessionId;
    if (e.phase === "started") existing.started = true;
    else {
      existing.finished = true;
      if (e.ok !== undefined) existing.ok = e.ok;
      if (e.error) existing.error = e.error;
    }
    nestedRows.set(key, existing);
  }
  for (const row of nestedRows.values()) {
    // A finished-without-started row is a pre-execution rejection, not evidence
    // of interrupted side effects.
    if (!row.started) continue;
    const item = {
      id: row.id,
      name: row.name,
      ...(row.parentToolCallId ? { parentToolCallId: row.parentToolCallId } : {}),
      ...(row.subagentSessionId ? { subagentSessionId: row.subagentSessionId } : {}),
    };
    const policy = resolveReplayPolicy?.(row.name);
    if (!row.finished) {
      if (policy === "safe") nestedReplaySafe.push(item);
      else nestedNeedsVerify.push(item);
    } else if (row.ok !== false && !row.error) {
      nestedCompleted.push(item);
    } else if (row.error?.code === "interrupted" && row.error.retryable) {
      nestedReplaySafe.push(item);
    } else if (row.error?.code === "outcome_unknown" || row.error?.retryable === false) {
      nestedNeedsVerify.push(item);
    } else if (policy === "safe") {
      nestedCompleted.push(item);
    } else {
      nestedNeedsVerify.push(item);
    }
  }

  return { completed, replaySafe, needsVerify, nestedCompleted, nestedReplaySafe, nestedNeedsVerify };
}

/** Build the volatile resume note fragment for an interrupted claim. */
export function interruptedClaimResumeNote(
  claim?: Pick<ExecutionClaim, "lastSeq" | "phase">,
  checkpoint?: ToolCallCheckpointSummary,
): string {
  const seqHint =
    claim?.lastSeq !== undefined
      ? `The durable claim last advanced at event index ${claim.lastSeq}` +
        (claim.phase ? ` during the "${claim.phase}" phase` : "") +
        `. Tool results after that point may be incomplete or untrustworthy — ` +
        `verify on-disk state before re-issuing mutating calls.\n`
      : "";
  const cpLines: string[] = [];
  if (checkpoint) {
    if (checkpoint.completed.length > 0) {
      cpLines.push(
        `- Completed tool calls (DO NOT repeat): ${checkpoint.completed.map((c) => `${c.name}[${c.id}]`).join(", ")}\n`,
      );
    }
    if (checkpoint.replaySafe.length > 0) {
      cpLines.push(
        `- Interrupted replay-safe calls (safe to re-run): ${checkpoint.replaySafe.map((c) => `${c.name}[${c.id}]`).join(", ")}\n`,
      );
    }
    if (checkpoint.needsVerify.length > 0) {
      cpLines.push(
        `- Interrupted calls requiring verification before replay: ${checkpoint.needsVerify.map((c) => `${c.name}[${c.id}]`).join(", ")}\n`,
      );
    }
    const nestedLabel = (c: NestedInvocationCheckpointItem): string =>
      `${c.name}[${c.id}${c.parentToolCallId ? `←${c.parentToolCallId}` : ""}${c.subagentSessionId ? `@${c.subagentSessionId}` : ""}]`;
    if ((checkpoint.nestedCompleted?.length ?? 0) > 0) {
      cpLines.push(
        `- Completed nested invocations (DO NOT repeat): ${checkpoint.nestedCompleted.map(nestedLabel).join(", ")}\n`,
      );
    }
    if ((checkpoint.nestedReplaySafe?.length ?? 0) > 0) {
      cpLines.push(
        `- Interrupted nested invocations (safe to re-run): ${checkpoint.nestedReplaySafe.map(nestedLabel).join(", ")}\n`,
      );
    }
    if ((checkpoint.nestedNeedsVerify?.length ?? 0) > 0) {
      cpLines.push(
        `- Interrupted nested invocations requiring verification before replay: ${checkpoint.nestedNeedsVerify.map(nestedLabel).join(", ")}\n`,
      );
    }
  }
  return (
    `<interrupted_run>\n` +
    `The previous run in this session was cut off by a crash or server restart ` +
    `(not a normal end-of-turn, and not a user cancel). Treat the user's next ` +
    `message as continuing the same conversation:\n` +
    `- Read the plan and the checkpoint above to see which steps are already ` +
    `done — do NOT repeat completed work.\n` +
    `- Resume at the first unfinished step and stay inside the original task.\n` +
    `- If the prior state is unclear, briefly say what you think is done and ` +
    `ask before redoing it.\n` +
    cpLines.join("") +
    seqHint +
    `</interrupted_run>`
  );
}

async function readSuspendedClaimDetail(
  sessionId: string,
  transcriptPath: string,
): Promise<{
  cwd: string;
  lastStatus: "running" | "waiting_permission";
  claim?: ExecutionClaim;
} | null> {
  try {
    const text = await readFile(transcriptPath, "utf-8");
    const parsed: Event[] = [];
    let cwd = "(unknown)";
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as Event;
        parsed.push(e);
        if (e.cwd) cwd = e.cwd;
      } catch {
        /* skip */
      }
    }
    const projected: SessionProjection = foldSessionProjection(parsed);
    if (!projected.run.interruptedMidFlight) {
      return null;
    }
    const lastClaim = projected.run.lastClaim;
    return {
      cwd,
      lastStatus: projected.run.lastStatus as "running" | "waiting_permission",
      ...(lastClaim ? { claim: lastClaim as ExecutionClaim } : {}),
    };
  } catch {
    return null;
  }
}

async function suspendedSessionsFullScan(): Promise<SuspendedClaim[]> {
  // Only live transcripts can carry an in-flight tail; scan covers both the
  // flat legacy layout and the date-tiered one.
  const entries = (await scanSessionsDir(SESSIONS_DIR)).filter((e) => !e.cold);
  const out: SuspendedClaim[] = [];
  for (const entry of entries) {
    const id = entry.id;
    const detail = await readSuspendedClaimDetail(id, entry.path);
    if (detail) {
      out.push({
        sessionId: id,
        cwd: detail.cwd,
        lastStatus: detail.lastStatus,
        ...(detail.claim ? { claim: detail.claim } : {}),
      });
    }
  }
  return out;
}

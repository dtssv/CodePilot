// Durable-execution claim helpers over the existing JSONL status stream.
//
 // Claims already ride `status:running` (open/update) and clear on claim-less
 // `idle`. These helpers list suspended tails, derive a resume budget from
 // fingerprint seal history, and seal orphaned in-flight sessions — without
 // new claim fields or auto-resuming the agent.

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CodepilotConfig, Event, ExecutionClaim } from "../types.js";
import { SESSIONS_DIR } from "./sessionPaths.js";
import type { ReconcileSummary } from "./sessionFactory.js";

export type SuspendedClaim = {
  sessionId: string;
  cwd: string;
  lastStatus: "running" | "waiting_permission";
  /** Last claim-bearing status in the file, when one was recorded. */
  claim?: ExecutionClaim;
};

const DEFAULT_RESUME_WINDOW_MS = 10 * 60_000;

/** Full JSONL scan — does not open a Session or seal. */
export async function listSuspendedClaims(opts?: {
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
export async function releaseOrphanedChildClaims(opts?: {
  config?: CodepilotConfig;
}): Promise<ReconcileSummary> {
  // Dynamic import avoids a sessionFactory ↔ persist ↔ claims cycle.
  const { recoverSuspendedSessions } = await import("./sessionFactory.js");
  return recoverSuspendedSessions({ config: opts?.config });
}

export interface ToolCallCheckpointSummary {
  /** Tool calls from the interrupted turn that already have a non-interrupted result (skip). */
  completed: Array<{ id: string; name: string }>;
  /** Tool calls interrupted mid-flight whose replay policy is "safe" (safe to re-run). */
  replaySafe: Array<{ id: string; name: string }>;
  /** Tool calls interrupted mid-flight with side-effect risk (verify on-disk state first). */
  needsVerify: Array<{ id: string; name: string }>;
}

import type { ToolReplayPolicy } from "../tools/types.js";

/** Extract per-tool-call checkpoint facts from the last assistant tool batch in `events`. */
export function summarizeInterruptedToolCheckpoint(
  events: readonly Event[],
  resolveReplayPolicy?: (toolName: string) => ToolReplayPolicy | undefined,
): ToolCallCheckpointSummary {
  const completed: Array<{ id: string; name: string }> = [];
  const replaySafe: Array<{ id: string; name: string }> = [];
  const needsVerify: Array<{ id: string; name: string }> = [];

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

  return { completed, replaySafe, needsVerify };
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
): Promise<{
  cwd: string;
  lastStatus: "running" | "waiting_permission";
  claim?: ExecutionClaim;
} | null> {
  try {
    const text = await readFile(join(SESSIONS_DIR, `${sessionId}.jsonl`), "utf-8");
    let lastStatus: string | null = null;
    let cwd = "(unknown)";
    let lastClaim: ExecutionClaim | undefined;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as Event;
        if (e.type === "status") {
          lastStatus = e.status;
          if (e.claim) lastClaim = e.claim;
        }
        if (e.cwd) cwd = e.cwd;
      } catch {
        /* skip */
      }
    }
    if (lastStatus !== "running" && lastStatus !== "waiting_permission") {
      return null;
    }
    return {
      cwd,
      lastStatus,
      ...(lastClaim ? { claim: lastClaim } : {}),
    };
  } catch {
    return null;
  }
}

async function suspendedSessionsFullScan(): Promise<SuspendedClaim[]> {
  let entries: string[];
  try {
    entries = await readdir(SESSIONS_DIR);
  } catch {
    return [];
  }
  const out: SuspendedClaim[] = [];
  for (const name of entries) {
    if (!name.endsWith(".jsonl")) continue;
    const id = name.slice(0, -".jsonl".length);
    const detail = await readSuspendedClaimDetail(id);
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

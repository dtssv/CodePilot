// Checkpoint file IO: path resolution, reading, existence, round-append and
// prompt summarisation for session checkpoint files. Leaf module — pure file
// machinery, no compaction/generation coupling.

import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { projectStatePath } from "@codepilot/platform/projectState.js";

/** Resolve the on-disk path for a session's checkpoint (home project state). */
export function checkpointPath(cwd: string, sessionId: string): string {
  return projectStatePath(cwd, "checkpoints", `${sessionId}.md`);
}

/** Pre-migration path under the workspace (read fallback only). */
export function legacyCheckpointPath(cwd: string, sessionId: string): string {
  return join(cwd, ".codepilot", "checkpoints", `${sessionId}.md`);
}

/** Read the persisted checkpoint text (or null if none). */
export async function readCheckpoint(cwd: string, sessionId: string): Promise<string | null> {
  try {
    return await readFile(checkpointPath(cwd, sessionId), "utf-8");
  } catch {
    try {
      return await readFile(legacyCheckpointPath(cwd, sessionId), "utf-8");
    } catch {
      return null;
    }
  }
}

/** True if a checkpoint file exists for this session. */
export async function checkpointExists(cwd: string, sessionId: string): Promise<boolean> {
  try {
    await access(checkpointPath(cwd, sessionId));
    return true;
  } catch {
    try {
      await access(legacyCheckpointPath(cwd, sessionId));
      return true;
    } catch {
      return false;
    }
  }
}

/** Build a short summary suitable for system-prompt injection. */
export function summariseCheckpointForPrompt(text: string, maxChars = 1800): string {
  // The checkpoint file is already sectioned; we keep the first 1-2 lines
  // of each section and strip the rest. Cheap and stable.
  const sections = text.split(/^##\s+/m);
  const head = sections[0]?.split("\n").slice(0, 2).join("\n") ?? "";
  const out: string[] = [`[Earlier-session checkpoint]\n${head.trim()}`];
  for (const sec of sections.slice(1)) {
    const newline = sec.indexOf("\n");
    if (newline < 0) continue;
    const title = sec.slice(0, newline).trim();
    const body = sec.slice(newline + 1).trim();
    const head2 = body.split(/\r?\n/).slice(0, 4).join("\n");
    out.push(`## ${title}\n${head2}`);
  }
  const joined = out.join("\n\n");
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars)}\n\n[...truncated ${joined.length - maxChars} chars]`;
}

// A round header at a line start, or glued straight onto an ISO timestamp by
// older writers (`...Z### Round 2`); both must count or a resumed run replays.
const ROUND_HEADER_RE = /(?:^|Z)### Round (\d+) —/gm;
const ROUND_LINE_RE = /(?:^|Z)### Round (\d+) — (running|completed|blocked|round_limit)(?: \[goal:([^\]]+)\])?/gm;

/** Highest round number recorded in a goal checkpoint (0 when none). */
export function lastCheckpointRound(text: string): number {
  let last = 0;
  for (const m of text.matchAll(ROUND_HEADER_RE)) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > last) last = n;
  }
  return last;
}

export function lastCheckpointStatus(text: string): "running" | "completed" | "blocked" | "round_limit" | undefined {
  let last: "running" | "completed" | "blocked" | "round_limit" | undefined;
  for (const m of text.matchAll(ROUND_LINE_RE)) {
    last = m[2] as "running" | "completed" | "blocked" | "round_limit";
  }
  return last;
}

/** Highest round recorded for one goal id (0 when the goal has no rounds in
 * this checkpoint). Rounds from other goals never leak into the count. */
export function lastCheckpointRoundForGoal(text: string, goalId: string): number {
  let last = 0;
  for (const m of text.matchAll(ROUND_LINE_RE)) {
    if (m[3] !== goalId) continue;
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > last) last = n;
  }
  return last;
}

/** Last recorded status for one goal id, if any. */
export function lastCheckpointStatusForGoal(text: string, goalId: string): "running" | "completed" | "blocked" | "round_limit" | undefined {
  let last: "running" | "completed" | "blocked" | "round_limit" | undefined;
  for (const m of text.matchAll(ROUND_LINE_RE)) {
    if (m[3] !== goalId) continue;
    last = m[2] as "running" | "completed" | "blocked" | "round_limit";
  }
  return last;
}

/** Append a round-level delta to an existing checkpoint (used by goal loop). */
export async function appendCheckpointRound(
  cwd: string,
  sessionId: string,
  round: number,
  status: "running" | "completed" | "blocked" | "round_limit",
  reason: string | undefined,
  blockedReason: string | undefined,
  goalId?: string,
): Promise<void> {
  const path = checkpointPath(cwd, sessionId);
  let existing = "";
  try {
    existing = await readFile(path, "utf-8");
  } catch {
    /* fresh */
  }
  const goalTag = goalId ? ` [goal:${goalId}]` : "";
  const block =
    "\n" +
    [
      `### Round ${round} — ${status}${goalTag} @ ${new Date().toISOString()}`,
      reason ? `**Reason:** ${reason}` : "",
      blockedReason ? `**Blocked reason:** ${blockedReason}` : "",
    ]
      .filter((l) => l !== "")
      .join("\n") +
    "\n";
  await mkdir(dirname(path), { recursive: true });
  // Ensure the previous block ends with a newline (older files could be glued).
  const sep = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  await writeFile(path, existing + sep + block, "utf-8");
}

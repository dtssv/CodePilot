// Team result rendering and conclusion parsing: verbatim/vote/leader merge
// text assembly plus the structured extraction of leader assignments and votes
// from model conclusions. Pure functions — no orchestration state.

import type {
  TeamConflict,
  TeamMemberResult,
  TeamRunResult,
  TeamSpec,
} from "./teams.js";

export function firstObjective(spec: TeamSpec): string | undefined {
  for (const m of spec.members) {
    const o = m.objective?.trim();
    if (o) return o;
  }
  return undefined;
}

export function conflictFooter(conflicts: TeamConflict[]): string {
  if (conflicts.length === 0) return "";
  return (
    `### File conflicts\n` +
    `These files were written by more than one member; verify them:\n` +
    conflicts.map((c) => `- \`${c.file}\` — ${c.members.join(", ")}`).join("\n")
  );
}

/** The no-model merge: every conclusion, verbatim, under its member. */
export function concatSummary(
  members: TeamMemberResult[],
  conflicts: TeamConflict[],
): string {
  const body = members
    .map(
      (m) =>
        `### ${m.name} (${m.role}) — ${m.ok ? `${m.steps} step(s)` : "FAILED"}` +
        (m.sessionId ? ` — session ${m.sessionId}` : "") +
        `${m.failureKind ? ` (${m.failureKind})` : ""}\n\n` +
        `_Objective:_ ${m.objective}\n\n${m.conclusion}`,
    )
    .join("\n\n---\n\n");
  const footer = conflictFooter(conflicts);
  return footer ? `${body}\n\n---\n\n${footer}` : body;
}

// ---------------------------------------------------------------------------
// Parsing the leader's structured output
// ---------------------------------------------------------------------------

/** Pull a JSON value out of a sub-agent conclusion (possibly fenced). */
export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [fenced?.[1]?.trim(), text.trim()].filter(
    (s): s is string => typeof s === "string" && s.length > 0,
  );
  for (const c of candidates) {
    try {
      return JSON.parse(c);
    } catch {
 /* try the next candidate */
    }
  }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
 /* give up */
    }
  }
  return null;
}

/** member name → objective, from the leader's decomposition output. */
export function parseAssignments(conclusion: string): Map<string, string> {
  const out = new Map<string, string>();
  const parsed = extractJson(conclusion);
  if (typeof parsed !== "object" || parsed === null) return out;
  const list = (parsed as { assignments?: unknown }).assignments;
  if (!Array.isArray(list)) return out;
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) continue;
    const { member, objective } = entry as Record<string, unknown>;
    if (typeof member !== "string" || typeof objective !== "string") continue;
    if (objective.trim().length === 0) continue;
    out.set(member, objective.trim());
  }
  return out;
}

export interface TeamVote {
  winner: string;
  rationale: string;
  agreedWith?: string[];
}

export function parseVote(conclusion: string): TeamVote | null {
  const parsed = extractJson(conclusion);
  if (typeof parsed !== "object" || parsed === null) return null;
  const o = parsed as Record<string, unknown>;
  if (typeof o.winner !== "string" || o.winner.trim().length === 0) return null;
  const agreed = Array.isArray(o.agreed_with_winner)
    ? o.agreed_with_winner.filter((x): x is string => typeof x === "string")
    : undefined;
  return {
    winner: o.winner.trim(),
    rationale:
      typeof o.rationale === "string" && o.rationale.trim().length > 0
        ? o.rationale.trim()
        : "(no rationale given)",
    agreedWith: agreed,
  };
}

// ---------------------------------------------------------------------------
// Rendering for the `task` tool result
// ---------------------------------------------------------------------------

/** Format a team run as the text the parent agent receives. */
export function renderTeamResult(result: TeamRunResult): string {
  const okCount = result.members.filter((m) => m.ok).length;
  const head =
    `Team finished: ${okCount}/${result.members.length} members succeeded, ` +
    `merge strategy "${result.mergeStrategy}"` +
    (result.conflicts.length > 0
      ? `, ${result.conflicts.length} file conflict(s)`
      : "") +
    ".";
  const parts = [head, "", result.summary];
  if (result.worktree) {
    const wt = result.worktree;
    const integrated = result.fileMerge !== undefined;
    const label = integrated ? "merged team deliverable" : "shared worktree";
    if (wt.worktreeRemoved === false) {
      parts.push(
        "",
        `[${label} preservation warning — branch ${wt.branch}]`,
        `Snapshotting the worktree failed, so the checkout was left at ${wt.path} rather than deleting the only copy.`,
      );
    } else if (wt.branchKept === false) {
      parts.push(
        "",
        `[shared worktree — no changes]`,
        "The temporary worktree and empty branch were removed.",
      );
    } else {
      parts.push(
        "",
        `[${label} — branch ${wt.branch}${wt.commitSha ? `, commit ${wt.commitSha.slice(0, 12)}` : ""}]`,
        wt.diffStat.length > 0 ? wt.diffStat : "(changes preserved)",
        integrated
          ? "Every member's file changes are merged into this branch; conflicted files carry git conflict markers naming the members. The worktree directory was removed."
          : "The worktree directory was removed; the branch is kept for you to review or merge.",
      );
    }
  }
  if (result.fileMerge && result.fileMerge.outcomes.length > 0) {
    const groups = new Map<string, number>();
    for (const o of result.fileMerge.outcomes) {
      groups.set(o.resolution, (groups.get(o.resolution) ?? 0) + 1);
    }
    parts.push(
      "",
      "[file merge]",
      ...[...groups.entries()].map(([res, n]) => `- ${n} file(s): ${res}`),
    );
  }
  if (result.notes.length > 0) {
    parts.push("", `[notes]`, ...result.notes.map((n) => `- ${n}`));
  }
  return parts.join("\n");
}

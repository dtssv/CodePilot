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
// Semantic merge report
// ---------------------------------------------------------------------------

/** One line of the file-attribution table: whose write set carries the file. */
interface MergeFileAttribution {
  file: string;
  members: string[];
  contested: boolean;
}

interface TeamMergeReport {
  objective?: string;
  /** Per-member outcome lines: role, terminal status, step count, write set. */
  members: Array<{
    name: string;
    role: string;
    ok: boolean;
    failureKind?: string;
    steps: number;
    filesTouched: string[];
  }>;
  /** Union of every member write set, attributed — the merge's actual surface. */
  files: MergeFileAttribution[];
  /** Conflicts semanticized: not just "both wrote it" but why it matters. */
  conflictReasons: Array<{ file: string; members: string[]; reason: string }>;
  /** Residual risks the parent must not lose: derived, never silent. */
  residualRisks: string[];
}

function conflictReasonText(c: TeamConflict): string {
  switch (c.resolution) {
    case "conflict-markers":
      return "overlapping edits — the integration tree carries conflict markers and does not build until resolved";
    case "conflict-modify-delete":
      return "one member modified a file another deleted — the merge cannot reconcile intent";
    case "conflict-binary":
      return "binary file written by multiple members — no textual merge is possible";
    default:
      return "written by multiple members without an isolated merge — last writer won silently";
  }
}

/** Deterministic semantic readout of a team merge: every field derived from
 * member evidence already on the result — nothing asked of a model, so the
 * report cannot flatter a bad merge. */
export function buildTeamMergeReport(result: TeamRunResult): TeamMergeReport {
  const attribution = new Map<string, string[]>();
  for (const m of result.members) {
    for (const f of m.filesTouched) {
      const list = attribution.get(f) ?? [];
      list.push(m.name);
      attribution.set(f, list);
    }
  }
  const contested = new Set(result.conflicts.map((c) => c.file));
  const files: MergeFileAttribution[] = [...attribution.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([file, members]) => ({ file, members, contested: contested.has(file) }));
  const residualRisks: string[] = [];
  const failed = result.members.filter((m) => !m.ok);
  if (failed.length > 0) {
    residualRisks.push(
      `${failed.length} member(s) failed (${failed.map((m) => `${m.name}: ${m.failureKind ?? "failed"}`).join(", ")}) — their scope is absent from the merge, not empty`,
    );
  }
  for (const c of result.conflicts) {
    if (c.resolution === "conflict-markers") {
      residualRisks.push(`\`${c.file}\` carries unresolved conflict markers`);
    } else if (!c.resolution) {
      residualRisks.push(`\`${c.file}\` was last-writer-won — earlier work in it is silently gone`);
    }
  }
  return {
    members: result.members.map((m) => ({
      name: m.name,
      role: m.role,
      ok: m.ok,
      failureKind: m.failureKind,
      steps: m.steps,
      filesTouched: m.filesTouched,
    })),
    files,
    conflictReasons: result.conflicts.map((c) => ({
      file: c.file,
      members: c.members,
      reason: conflictReasonText(c),
    })),
    residualRisks,
  };
}

/** Compact rendering of the merge report for the parent agent. Section order
 * fixed: outcome table → write surface → conflict reasons → residual risks. */
export function renderMergeReport(report: TeamMergeReport): string {
  const parts: string[] = ["### Merge report"];
  const wroteAny = report.files.length > 0;
  if (wroteAny) {
    parts.push(
      "Write surface:",
      ...report.files.map(
        (f) => `- \`${f.file}\` — ${f.members.join(", ")}${f.contested ? " ⚠ contested" : ""}`,
      ),
    );
  } else {
    parts.push("Write surface: (no member wrote files)");
  }
  if (report.conflictReasons.length > 0) {
    parts.push(
      "Conflict reasons:",
      ...report.conflictReasons.map((c) => `- \`${c.file}\` (${c.members.join(", ")}): ${c.reason}`),
    );
  }
  if (report.residualRisks.length > 0) {
    parts.push("Residual risks:", ...report.residualRisks.map((r) => `- ${r}`));
  }
  return parts.join("\n");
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
  const report = renderMergeReport(buildTeamMergeReport(result));
  if (report.split("\n").length > 1) parts.push("", report);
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

interface TriageDecision {
  member: string;
  respawn: boolean;
  note?: string;
}

/** Parse the leader's triage verdicts. Unknown members and malformed rows are
 * dropped — a hallucinated name must never respawn anything. */
export function parseTriage(conclusion: string, validMembers: Set<string>): TriageDecision[] {
  const out: TriageDecision[] = [];
  const parsed = extractJson(conclusion);
  if (typeof parsed !== "object" || parsed === null) return out;
  const list = (parsed as { decisions?: unknown }).decisions;
  if (!Array.isArray(list)) return out;
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) continue;
    const { member, respawn, note } = entry as Record<string, unknown>;
    if (typeof member !== "string" || typeof respawn !== "boolean") continue;
    if (!validMembers.has(member)) continue;
    out.push({ member, respawn, ...(typeof note === "string" ? { note } : {}) });
  }
  return out;
}


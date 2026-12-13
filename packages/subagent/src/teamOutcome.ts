// Team outcome combining: write-path extraction and same-file conflict
// detection across member results, plus merge-strategy outcome assembly
// (leader summary / voting / concat).

import {
  concatSummary,
  conflictFooter,
  parseVote,
} from "./teamRender.js";
import {
  summaryPrompt,
  VOTE_SCHEMA,
  votePrompt,
} from "./teamPrompts.js";
import type { Event } from "@codepilot/contracts/events.js";
import type {
  SubagentRunResult,
  SubagentRunSpec,
} from "./subagentPrimitives.js";
import type {
  MergeStrategy,
  TeamConflict,
  TeamMemberResult,
  TeamMemberSpec,
  TeamRunDeps,
  TeamSpec,
} from "./teamSpec.js";

/** Tools whose calls mean "this member wrote to a file". */
const WRITE_TOOLS = new Set([
  "write_file",
  "edit_file",
  "apply_patch",
  "notebook_edit",
]);

/** Extract the target path from a write-tool call's input, if there is one. */
export function writtenPath(toolName: string, input: unknown): string | null {
  if (!WRITE_TOOLS.has(toolName)) return null;
  if (typeof input !== "object" || input === null) return null;
  const o = input as Record<string, unknown>;
  for (const key of ["path", "file_path", "filePath", "notebook_path", "file"]) {
    const v = o[key];
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return null;
}

/** Files written by two or more members, sorted for stable output. */
export function detectConflicts(members: TeamMemberResult[]): TeamConflict[] {
  const byFile = new Map<string, Set<string>>();
  for (const m of members) {
    for (const f of m.filesTouched) {
      const set = byFile.get(f) ?? new Set<string>();
      set.add(m.name);
      byFile.set(f, set);
    }
  }
  const out: TeamConflict[] = [];
  for (const [file, names] of byFile) {
    if (names.size > 1) out.push({ file, members: [...names].sort() });
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

interface MergeContext {
  objective: string;
  results: TeamMemberResult[];
  conflicts: TeamConflict[];
  notes: string[];
  hasLeader: boolean;
  leaderIndex: number;
  names: string[];
  spec: TeamSpec;
}

export async function mergeResults(
  strategy: MergeStrategy,
  ctx: MergeContext,
  deps: TeamRunDeps,
  cwd: string,
  runSpec: (
    m: TeamMemberSpec,
    name: string,
    objective: string,
    cwd: string,
    onEvent?: (e: Event) => void,
  ) => SubagentRunSpec,
  runMember: (
    deps: TeamRunDeps,
    spec: SubagentRunSpec,
  ) => Promise<SubagentRunResult>,
): Promise<{ summary: string; strategy: MergeStrategy; notes: string[] }> {
  const notes: string[] = [];
  const concat = (): string => concatSummary(ctx.results, ctx.conflicts);

  if (strategy === "concat" || deps.signal?.aborted) {
    return { summary: concat(), strategy: "concat", notes };
  }

 // Both remaining strategies need a member to run the merge pass. A leader
 // is the natural choice; without one we synthesise a read-only judge
 // rather than refusing, and record that we did.
  const merger: TeamMemberSpec = ctx.hasLeader
    ? ctx.spec.members[ctx.leaderIndex]!
    : { role: "leader", agent_type: "explore" };
  const mergerName = ctx.hasLeader ? ctx.names[ctx.leaderIndex]! : "team-judge";
  if (!ctx.hasLeader) {
    notes.push(
      `merge_strategy "${strategy}" needs a leader; an implicit read-only ${mergerName} performed the merge`,
    );
  }

  if (strategy === "voting") {
    const usable = ctx.results.filter((r) => r.ok);
    if (usable.length < 2) {
      notes.push(
        `voting needs at least 2 successful members (got ${usable.length}); fell back to concat`,
      );
      return { summary: concat(), strategy: "concat", notes };
    }
    try {
      const r = await runMember(deps, {
        ...runSpec(merger, mergerName, votePrompt(ctx.objective, usable), cwd),
        outputSchema: VOTE_SCHEMA,
      });
      const vote = parseVote(r.conclusion);
      const winner = usable.find((m) => m.name === vote?.winner);
      if (!vote || !winner) {
        notes.push("vote result was unusable; fell back to concat");
        return { summary: concat(), strategy: "concat", notes };
      }
      const agreed = (vote.agreedWith ?? []).filter((n) =>
        usable.some((m) => m.name === n),
      );
      const header =
        `Team vote: **${winner.name}** wins ` +
        `(${agreed.length + 1}/${usable.length} in agreement).\n` +
        `Rationale: ${vote.rationale}\n`;
      return {
        summary: `${header}\n${winner.conclusion}\n\n${conflictFooter(ctx.conflicts)}`.trim(),
        strategy: "voting",
        notes,
      };
    } catch (err) {
      notes.push(`voting pass failed (${(err as Error).message}); fell back to concat`);
      return { summary: concat(), strategy: "concat", notes };
    }
  }

 // leader_summary
  try {
    const r = await runMember(
      deps,
      runSpec(
        merger,
        mergerName,
        summaryPrompt(ctx.objective, ctx.results, ctx.conflicts),
        cwd,
      ),
    );
    return { summary: r.conclusion, strategy: "leader_summary", notes };
  } catch (err) {
    notes.push(
      `leader summary failed (${(err as Error).message}); fell back to concat`,
    );
    return { summary: concat(), strategy: "concat", notes };
  }
}

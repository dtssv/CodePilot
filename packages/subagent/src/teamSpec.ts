// Team spec vocabulary: roles, merge strategies, member/team specs, run
// results, conflict records, run dependencies — plus roster naming and
// spec validation.

import type { SubagentRunner } from "./subagentPrimitives.js";
import type { Event } from "@codepilot/contracts/events.js";

/**
 * A member's role: `leader` (decomposes the goal, writes the final report;
 * runs read-only to avoid conflicting with workers), `worker` (carries out an
 * assignment, may edit), `specialist` (a worker with a narrow remit).
 */
export type TeamRole = "leader" | "worker" | "specialist";

export const TEAM_ROLES: readonly TeamRole[] = ["leader", "worker", "specialist"];

/** How the members' conclusions become one answer. */
export type MergeStrategy = "leader_summary" | "voting" | "concat";

export const MERGE_STRATEGIES: readonly MergeStrategy[] = ["leader_summary", "voting", "concat"];

export interface TeamMemberSpec {
  role: TeamRole;
  /**
   * What this member should do. Optional for workers when a leader is
   * present: the leader is then asked to write the assignment. Required for
   * the leader itself only in the sense that it inherits the team objective.
   */
  objective?: string | undefined;
  /** Display name used in logs and `team_message` events. Defaults to
   * `<role>-<n>`. Must be unique within the team. */
  name?: string | undefined;
  /** Sub-agent type (built-in `explore`/`worker`, or a custom agent name).
   * Defaults to `explore` for leaders and `worker` for everyone else. */
  agent_type?: string | undefined;
  tools?: string[] | undefined;
  model?: string | undefined;
  maxSteps?: number | undefined;
}

export interface TeamSpec {
  /** The shared goal. Used for leader decomposition and for the merge pass. */
  objective?: string | undefined;
  members: TeamMemberSpec[];
  /** Default: `leader_summary` when the team has a leader, else `concat`. */
  merge_strategy?: MergeStrategy | undefined;
  /** Run every member in one linked git worktree instead of the parent cwd,
   * so a team that edits files leaves the user's working tree untouched.
   * Default true; set false only when the members must edit the parent checkout.
   * @deprecated Use {@link TeamSpec.isolation} — explicit true maps to "shared",
   * explicit false to "none". When neither is set the default is "per-member". */
  shared_worktree?: boolean | undefined;
  /** Filesystem isolation between members:
   * - `"per-member"` (default): every editing member works in its OWN git
   *   worktree; concurrent writes can never overwrite each other, and the
   *   file-level merge into one integration worktree is a structured,
   *   conflict-surfacing step (`git merge-file` per multiply-touched file).
   * - `"shared"`: legacy single shared worktree — members see each other's
   *   files mid-run, but concurrent same-file writes physically overwrite.
   *   Explicit opt-in only.
   * - `"none"`: members edit the parent checkout directly. Explicit opt-in
   *   only — the riskiest mode. */
  isolation?: "per-member" | "shared" | "none" | undefined;
  /** Seed the shared task_board from the leader's assignments (one open task
   * per member, self-claimed at start) so members can coordinate mid-run.
   * Off by default. */
  team_board?: boolean | undefined;
}

export interface TeamMemberResult {
  name: string;
  role: TeamRole;
  /** The objective actually executed (possibly written by the leader). */
  objective: string;
  conclusion: string;
  steps: number;
  ok: boolean;
  /** Stable durable session id of this member's sub-agent transcript. Use it
   * with `task({ continue_session_id })` to inspect or continue the member. */
  sessionId?: string | undefined;
  /** Structured terminal cause for a failed member. Absent when ok. */
  failureKind?: "cancelled" | "timeout" | "failed" | undefined;
  /** Files the member's write/edit tool calls targeted, relative-ish as the
   * member named them. Used for conflict detection. */
  filesTouched: string[];
}

/** Two or more members wrote to the same file. */
export interface TeamConflict {
  file: string;
  members: string[];
  /** Merge-engine outcome for this file when per-member isolation produced a
   * real merge — `conflict-markers` means the integration tree carries git
   * conflict markers naming the members; absent when conflicts come from
   * name-level detection (shared/none isolation). */
  resolution?: "conflict-markers" | "conflict-modify-delete" | "conflict-binary" | undefined;
}

export interface TeamRunResult {
  members: TeamMemberResult[];
  conflicts: TeamConflict[];
  /** The merged answer, per the merge strategy. */
  summary: string;
  mergeStrategy: MergeStrategy;
  /** Present when `shared_worktree` was requested and succeeded. */
  worktree?:
    | {
        path: string;
        branch: string;
        diffStat: string;
        commitSha?: string | undefined;
        branchKept?: boolean | undefined;
        worktreeRemoved?: boolean | undefined;
      }
    | undefined;
  /** Per-file merge outcomes when members ran isolated (per-member mode):
   * exactly whose content each merged file carries and which files needed
   * conflict resolution. Absent in shared/none modes. */
  fileMerge?:
    | {
        outcomes: Array<{
          path: string;
          members: string[];
          resolution: string;
        }>;
        error?: string | undefined;
      }
    | undefined;
  /** Why a requested feature was unavailable (worktree fallback, missing
   * leader, …). Surfaced to the parent rather than silently swallowed. */
  notes: string[];
}

export interface TeamRunDeps {
  runner: SubagentRunner;
  /** Causal parent span (the team-spawning tool call) — member spans join the
   * session trace through it. */
  parentSpan?: import("@codepilot/telemetry/telemetry.js").Span | undefined;
  cwd: string;
  /** Emits `team_message` events (persisted + streamed, never sent to the
   * model). Usually `ToolContext.emitEvent`. */
  emitEvent?: ((e: Event) => void | Promise<void>) | undefined;
  /** The parent `task` tool call id. When present together with emitEvent,
   * each member's lifecycle and inner events are relayed as `subagent` events
   * so the parent ledger can correlate team members with their transcripts. */
  parentToolCallId?: string | undefined;
  /** Shared concurrency limiter so a team cannot exceed the session's
   * sub-agent budget. */
  semaphore?:
    | {
        withPermit<T>(
          fn: () => Promise<T>,
          opts?: {
            signal?: AbortSignal | undefined;
            timeoutMs?: number | undefined;
            onTimeout?: (() => void) | undefined;
          },
        ): Promise<T>;
      }
    | undefined;
  /** Nesting depth of the spawned team members (caller depth + 1). */
  depth?: number | undefined;
  signal?: AbortSignal | undefined;
  /** Fired once per member as its run launches, with the control handles a
   * background dispatcher needs to register it: the member-local abort
   * controller, its steering mailbox, and the run promise. Foreground teams
   * simply omit it. */
  onMemberLaunch?:
    | ((info: {
        ownerId: string;
        objective: string;
        mailbox: import("./subagentJobs.js").SubagentMailbox;
        controller: AbortController;
        done: Promise<import("./subagentPrimitives.js").SubagentRunResult>;
      }) => void)
    | undefined;
  /** Optional per-member wall-clock budget. Timing out aborts that member. */
  subagentTimeoutMs?: number | undefined;
  /** Project state dir for the shared task_board (team_board seeding). */
  projectStateDir?: string | undefined;
}

// ---------------------------------------------------------------------------
// Member naming + validation
// ---------------------------------------------------------------------------

/** Assign stable, unique names to members, respecting explicit ones. */
export function nameMembers(members: TeamMemberSpec[]): string[] {
  const used = new Set<string>();
  const names: string[] = [];
  const counters = new Map<TeamRole, number>();
  for (const m of members) {
    let name = m.name?.trim();
    if (!name) {
      const n = (counters.get(m.role) ?? 0) + 1;
      counters.set(m.role, n);
      name = `${m.role}-${n}`;
    }
    // Explicit duplicates get a suffix rather than an error: a duplicated
    // name is a typo, not a reason to refuse to run the team.
    let unique = name;
    let i = 2;
    while (used.has(unique)) unique = `${name}#${i++}`;
    used.add(unique);
    names.push(unique);
  }
  return names;
}

export function validateTeam(spec: TeamSpec): string | null {
  if (!spec.members || spec.members.length === 0) return "team has no members";
  if (spec.members.length > 8) {
    return `team has ${spec.members.length} members; the maximum is 8`;
  }
  const leaders = spec.members.filter((m) => m.role === "leader");
  if (leaders.length > 1) {
    return `team has ${leaders.length} leaders; at most one is allowed`;
  }
  const doers = spec.members.filter((m) => m.role !== "leader");
  if (doers.length === 0) {
    return "team has only a leader; add at least one worker or specialist";
  }
  for (const m of spec.members) {
    if (!TEAM_ROLES.includes(m.role)) return `unknown role: ${String(m.role)}`;
  }
  const needsAssignment = doers.some((m) => !m.objective?.trim());
  if (needsAssignment && leaders.length === 0 && !spec.objective?.trim()) {
    return "every member needs an `objective`, or provide a team `objective` and a leader to write the assignments";
  }
  return null;
}

// ---------------------------------------------------------------------------
// File tracking (for conflict detection)
// ---------------------------------------------------------------------------

// Agent Teams: several sub-agents working on ONE goal with roles, a shared
// workspace, conflict detection, and a merge strategy. A leader splits the
// goal, members may share a worktree, same-file edits are detected, results
// are merged. Built on `SubagentRunner`; members are peers (can't spawn teams).

import { randomUUID } from "node:crypto";

import {
  emitParentUsage,
  linkAbortSignal,
  SubagentTimeoutError,
  withSubagentTimeout,
  type SubagentRunner,
  type SubagentRunResult,
  type SubagentRunSpec,
} from "../tools/task.js";
import type { Event, TeamMessageEvent } from "../types.js";
import {
  createWorktree,
  removeWorktree,
  snapshotWorktreeChanges,
  gitTouchedFiles,
  resolveRepoRoot,
  type WorktreeHandle,
  type WorktreeSnapshotResult,
} from "../workspace/worktree.js";
import { mergeMemberWorktrees, type TeamFileMergeResult } from "./teamMerge.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * A member's role: `leader` (decomposes the goal, writes the final report;
 * runs read-only to avoid conflicting with workers), `worker` (carries out an
 * assignment, may edit), `specialist` (a worker with a narrow remit).
 */
export type TeamRole = "leader" | "worker" | "specialist";

export const TEAM_ROLES: readonly TeamRole[] = ["leader", "worker", "specialist"];

/** How the members' conclusions become one answer. */
export type MergeStrategy = "leader_summary" | "voting" | "concat";

export const MERGE_STRATEGIES: readonly MergeStrategy[] = [
  "leader_summary",
  "voting",
  "concat",
];

export interface TeamMemberSpec {
  role: TeamRole;
 /**
 * What this member should do. Optional for workers when a leader is
 * present: the leader is then asked to write the assignment. Required for
 * the leader itself only in the sense that it inherits the team objective.
 */
  objective?: string;
 /** Display name used in logs and `team_message` events. Defaults to
 * `<role>-<n>`. Must be unique within the team. */
  name?: string;
 /** Sub-agent type (built-in `explore`/`worker`, or a custom agent name).
 * Defaults to `explore` for leaders and `worker` for everyone else. */
  agent_type?: string;
  tools?: string[];
  model?: string;
  maxSteps?: number;
}

export interface TeamSpec {
 /** The shared goal. Used for leader decomposition and for the merge pass. */
  objective?: string;
  members: TeamMemberSpec[];
 /** Default: `leader_summary` when the team has a leader, else `concat`. */
  merge_strategy?: MergeStrategy;
 /** Run every member in one linked git worktree instead of the parent cwd,
 * so a team that edits files leaves the user's working tree untouched.
 * Default true; set false only when the members must edit the parent checkout.
 * @deprecated Use {@link TeamSpec.isolation} — explicit true maps to "shared",
 * explicit false to "none". When neither is set the default is "per-member". */
  shared_worktree?: boolean;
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
  isolation?: "per-member" | "shared" | "none";
  /** Seed the shared task_board from the leader's assignments (one claimed task
 * per member) so members can coordinate mid-run. Off by default. */
  team_board?: boolean;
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
  sessionId?: string;
 /** Structured terminal cause for a failed member. Absent when ok. */
  failureKind?: "cancelled" | "timeout" | "failed";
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
  resolution?: "conflict-markers" | "conflict-modify-delete" | "conflict-binary";
}

export interface TeamRunResult {
  members: TeamMemberResult[];
  conflicts: TeamConflict[];
 /** The merged answer, per the merge strategy. */
  summary: string;
  mergeStrategy: MergeStrategy;
 /** Present when `shared_worktree` was requested and succeeded. */
  worktree?: {
    path: string;
    branch: string;
    diffStat: string;
    commitSha?: string;
    branchKept?: boolean;
    worktreeRemoved?: boolean;
  };
 /** Per-file merge outcomes when members ran isolated (per-member mode):
 * exactly whose content each merged file carries and which files needed
 * conflict resolution. Absent in shared/none modes. */
  fileMerge?: {
    outcomes: Array<{ path: string; members: string[]; resolution: string }>;
    error?: string;
  };
 /** Why a requested feature was unavailable (worktree fallback, missing
 * leader, …). Surfaced to the parent rather than silently swallowed. */
  notes: string[];
}

export interface TeamRunDeps {
  runner: SubagentRunner;
  cwd: string;
 /** Emits `team_message` events (persisted + streamed, never sent to the
 * model). Usually `ToolContext.emitEvent`. */
  emitEvent?: (e: Event) => void | Promise<void>;
 /** The parent `task` tool call id. When present together with emitEvent,
 * each member's lifecycle and inner events are relayed as `subagent` events
 * so the parent ledger can correlate team members with their transcripts. */
  parentToolCallId?: string;
 /** Shared concurrency limiter so a team cannot exceed the session's
 * sub-agent budget. */
  semaphore?: {
    withPermit<T>(
      fn: () => Promise<T>,
      opts?: { signal?: AbortSignal; timeoutMs?: number; onTimeout?: () => void },
    ): Promise<T>;
  };
 /** Nesting depth of the spawned team members (caller depth + 1). */
  depth?: number;
  signal?: AbortSignal;
  /** Optional per-member wall-clock budget. Timing out aborts that member. */
  subagentTimeoutMs?: number;
  /** Project state dir for the shared task_board (team_board seeding). */
  projectStateDir?: string;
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

/** JSON schema for the leader's decomposition pass. */
function assignmentSchema(names: string[]): Record<string, unknown> {
  return {
    type: "object",
    required: ["assignments"],
    properties: {
      assignments: {
        type: "array",
        description: `One entry per member that needs an assignment: ${names.join(", ")}`,
        items: {
          type: "object",
          required: ["member", "objective"],
          properties: {
            member: { type: "string", enum: names },
            objective: {
              type: "string",
              description:
                "A self-contained objective: the goal, the files/areas to work in, and exactly what to report back.",
            },
          },
        },
      },
    },
  };
}

function decomposePrompt(objective: string, roster: string): string {
  return (
    `You are the LEADER of an agent team working on this goal:\n\n${objective}\n\n` +
    `Your team:\n${roster}\n\n` +
    `Split the goal into one assignment per member listed as NEEDS-ASSIGNMENT. ` +
    `Investigate the codebase first (you are read-only) so the assignments name real ` +
    `files and real work. Rules:\n` +
    `- Assignments must be independently executable — members run in PARALLEL and ` +
    `cannot talk to each other.\n` +
    `- Do NOT give two members overlapping edits to the same file.\n` +
    `- Respect each member's stated remit (a specialist keeps its specialty).\n` +
    `- Each assignment states the goal, where to work, and what to report back.`
  );
}

function summaryPrompt(
  objective: string,
  members: TeamMemberResult[],
  conflicts: TeamConflict[],
): string {
  const body = members
    .map(
      (m) =>
        `<member name="${m.name}" role="${m.role}" ok="${m.ok}" steps="${m.steps}">\n` +
        `<objective>${m.objective}</objective>\n` +
        `<files_written>${m.filesTouched.join(", ") || "none"}</files_written>\n` +
        `<conclusion>\n${m.conclusion}\n</conclusion>\n</member>`,
    )
    .join("\n\n");
  const conflictBlock =
    conflicts.length > 0
      ? `\n\nFILE CONFLICTS — these files were written by more than one member, so ` +
        `their changes may have clobbered each other. Call this out explicitly and ` +
        `say what the user should verify:\n` +
        conflicts.map((c) => `- ${c.file}: ${c.members.join(", ")}`).join("\n")
      : "";

  return (
    `You are the LEADER of an agent team. The team's goal was:\n\n${objective}\n\n` +
    `Every member has finished. Write the team's single report for the parent agent.\n\n` +
    `${body}${conflictBlock}\n\n` +
    `Your report must: state what the team accomplished against the goal; list what ` +
    `each member changed; flag contradictions between members, unfinished work, and ` +
    `any file conflicts above; and end with what remains to be done ("none" if ` +
    `nothing). Do not re-do the members' work or re-read their files — synthesise ` +
    `what they reported. Be terse and concrete.`
  );
}

function votePrompt(objective: string, members: TeamMemberResult[]): string {
  const body = members
    .map(
      (m) =>
        `<candidate member="${m.name}" role="${m.role}">\n${m.conclusion}\n</candidate>`,
    )
    .join("\n\n");
  return (
    `Several agents independently worked on the same goal:\n\n${objective}\n\n` +
    `${body}\n\n` +
    `Decide which single answer the team should stand behind. Judge by agreement ` +
    `(what most members independently concluded), evidence quality, and internal ` +
    `consistency — not by length or confidence of tone. Return JSON: the winning ` +
    `member, a one-line rationale, and which members agreed with the winner.`
  );
}

const VOTE_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["winner", "rationale"],
  properties: {
    winner: { type: "string", description: "The name of the winning member." },
    rationale: { type: "string", description: "One line: why this answer won." },
    agreed_with_winner: {
      type: "array",
      items: { type: "string" },
      description: "Names of members whose conclusions agree with the winner.",
    },
  },
};

/**
 * Run an agent team to completion: validate → (shared worktree) → leader
 * decomposition → members in parallel → conflict detection → merge. Each
 * phase is narrated through `team_message` events.
 */
export async function runTeam(
  spec: TeamSpec,
  deps: TeamRunDeps,
): Promise<TeamRunResult> {
  const invalid = validateTeam(spec);
  if (invalid) throw new Error(`invalid team: ${invalid}`);

  const notes: string[] = [];
  const names = nameMembers(spec.members);
  const leaderIndex = spec.members.findIndex((m) => m.role === "leader");
  const hasLeader = leaderIndex >= 0;
  const objective = spec.objective?.trim() || firstObjective(spec) || "(no objective given)";
  const strategy: MergeStrategy =
    spec.merge_strategy ?? (hasLeader ? "leader_summary" : "concat");

  const emit = async (
    msg: Omit<TeamMessageEvent, "type" | "timestamp">,
  ): Promise<void> => {
    if (!deps.emitEvent) return;
    await deps.emitEvent({ type: "team_message", timestamp: Date.now(), ...msg });
  };

  // Relay one member's lifecycle/inner events into the parent session as
  // `subagent` wrapper events — the same correlation shape fan-out and
  // background sub-agents already produce. Best-effort like the other relay
  // paths: relay failure must not fail the member itself.
  const emitSubagent = (
    index: number,
    memberSpec: SubagentRunSpec,
    extra: {
      state?: "running" | "ok" | "failed" | "interrupted";
      event?: Event;
      summary?: string;
      steps?: number;
    },
  ): Promise<void> => {
    if (!deps.emitEvent || !deps.parentToolCallId) return Promise.resolve();
    return Promise.resolve(
      deps.emitEvent({
        type: "subagent",
        parentToolCallId: deps.parentToolCallId,
        index,
        objective: memberSpec.objective,
        sessionId: memberSpec.ownerId,
        ts: Date.now(),
        ...extra,
      } as Event),
    ).then(() => undefined, () => undefined);
  };

  const runSpec = (
    member: TeamMemberSpec,
    name: string,
    memberObjective: string,
    cwd: string,
    onEvent?: (e: Event) => void,
  ): SubagentRunSpec => ({
    objective: memberObjective,
    cwd,
    ownerId: `sub_${randomUUID()}`,
 // Leaders plan and summarise; they never need write access.
    agentType: member.agent_type ?? (member.role === "leader" ? "explore" : "worker"),
    tools: member.tools,
    model: member.model,
    maxSteps: member.maxSteps,
    depth: deps.depth,
    onEvent,
    signal: deps.signal,
 // Members never spawn worktree isolation of their own — the team layer
 // owns workspace topology. The cwd already IS the isolated checkout when
 // one exists (shared mode: the shared worktree; per-member mode: the
 // member's private worktree).
    isolation: "none",
    // Re-anchor the member's sandbox / delivery roots to its checkout when
    // that checkout is not the parent cwd — otherwise writes outside the
    // parent cwd would be rejected even though the cwd points there. Holds
    // for both modes because the cwd IS the worktree path exactly when the
    // member is isolated.
    sharedWorktreePath: cwd !== deps.cwd ? cwd : undefined,
  });

 // --- workspace setup by isolation mode -------------------------------
  // Default (neither field set) is per-member isolation:
  // concurrent member writes can never physically overwrite each other, and
  // the merge is a structured step. Legacy `shared_worktree` maps onto the
  // explicit modes.
  const isolation: "per-member" | "shared" | "none" =
    spec.isolation ??
    (spec.shared_worktree === true ? "shared" : spec.shared_worktree === false ? "none" : "per-member");

  let worktree: WorktreeHandle | null = null; // shared mode: the one shared checkout
  let worktreeSnapshot: WorktreeSnapshotResult | undefined;
  let memberCwd = deps.cwd;
  /** per-member mode: doer index → that member's private worktree. */
  const memberWorktrees = new Map<number, WorktreeHandle>();
  const memberWorktreeCwd = (index: number): string =>
    memberWorktrees.get(index)?.path ?? (isolation === "shared" ? memberCwd : deps.cwd);

  if (isolation === "shared") {
    const wt = await createWorktree({ cwd: deps.cwd, label: "team" });
    if (wt.ok) {
      worktree = wt.worktree;
      memberCwd = wt.worktree.path;
      await emit({
        from: "team",
        to: "all",
        kind: "status",
        content:
          `shared worktree ready: ${wt.worktree.path} (branch ${wt.worktree.branch}, ` +
          `base ${wt.worktree.baseRef})`,
      });
    } else {
      notes.push(
        `shared worktree unavailable (${wt.reason}: ${wt.message}); members ran in the parent cwd`,
      );
    }
  } else if (isolation === "per-member") {
    // One worktree per editing member, all forked from the same base commit —
    // created up-front so no member starts before its isolation exists. The
    // leader is read-only and stays in the parent cwd: it sees exactly the
    // baseline the members branched from. When the cwd is not a git repo at
    // all, skip the per-member creation storm: one concise degradation note.
    const repoRoot = await resolveRepoRoot(deps.cwd);
    if (repoRoot === null) {
      notes.push(
        "per-member isolation unavailable (not a git repo); members ran in the parent cwd — " +
          "concurrent same-file writes could overwrite each other",
      );
    } else {
      const doerIndexes = spec.members
        .map((m, i) => ({ m, i }))
        .filter((x) => x.m.role !== "leader")
        .map((x) => x.i);
      const created = await Promise.all(
        doerIndexes.map(async (i) => ({ i, wt: await createWorktree({ cwd: deps.cwd, label: `team-m${i}` }) })),
      );
      let failures = 0;
      for (const { i, wt } of created) {
        if (wt.ok) {
          memberWorktrees.set(i, wt.worktree);
        } else {
          failures++;
          notes.push(
            `member ${names[i]} worktree unavailable (${wt.reason}: ${wt.message}); ` +
              `that member ran in the parent cwd WITHOUT isolation`,
          );
        }
      }
      if (memberWorktrees.size > 0) {
        await emit({
          from: "team",
          to: "all",
          kind: "status",
          content:
            `per-member isolation: ${memberWorktrees.size} private worktree(s) ready ` +
            `(base ${[...memberWorktrees.values()][0]!.baseRef}); ` +
            `member writes cannot overwrite each other — conflicts merge structurally`,
        });
      }
      if (failures > 0 && memberWorktrees.size === 0) {
        notes.push(
          "per-member isolation unavailable entirely; ALL members ran in the parent cwd — " +
            "concurrent same-file writes could overwrite each other",
        );
      }
    }
  } else {
    notes.push(
      'isolation explicitly disabled (isolation: "none"); members edited the parent checkout directly',
    );
  }

  /** Snapshots already taken for member worktrees, so the finally cleanup
   * never re-commits or loses the preservation error state. */
  const memberSnapshots = new Map<number, WorktreeSnapshotResult>();
  /** Hoisted for the finally cleanup: the file-merge outcome owns the
   * integration worktree whose directory must be disposed either way. */
  let fileMerge: TeamFileMergeResult | undefined;
  const snapshotMember = async (index: number, wt: WorktreeHandle): Promise<WorktreeSnapshotResult> => {
    const cached = memberSnapshots.get(index);
    if (cached) return cached;
    const snap = await snapshotWorktreeChanges(wt, {
      message: `codepilot: snapshot team member ${names[index]}`,
    }).catch((err) => ({
      changed: true,
      snapshotCreated: false,
      diffStat: "",
      error: (err as Error).message ?? String(err),
    }));
    memberSnapshots.set(index, snap);
    return snap;
  };

  try {
 // --- leader decomposition -------------------------------------------
    const doers = spec.members
      .map((m, i) => ({ member: m, name: names[i]!, index: i }))
      .filter((x) => x.member.role !== "leader");
    const objectives = new Map<number, string>();
    for (const d of doers) {
      const own = d.member.objective?.trim();
      if (own) objectives.set(d.index, own);
    }
    const needAssignment = doers.filter((d) => !objectives.has(d.index));

    if (needAssignment.length > 0 && hasLeader && !deps.signal?.aborted) {
      const leader = spec.members[leaderIndex]!;
      const leaderName = names[leaderIndex]!;
      const roster = doers
        .map(
          (d) =>
            `- ${d.name} (${d.member.role})` +
            (objectives.has(d.index)
              ? `: already assigned — "${objectives.get(d.index)}"`
              : `: NEEDS-ASSIGNMENT`),
        )
        .join("\n");
      await emit({
        from: "team",
        to: leaderName,
        kind: "status",
        content: `decomposing the goal into ${needAssignment.length} assignment(s)`,
      });
      const plan = await runMember(
        deps,
        {
          ...runSpec(
            leader,
            leaderName,
            decomposePrompt(objective, roster),
            isolation === "shared" ? memberCwd : deps.cwd,
          ),
          outputSchema: assignmentSchema(needAssignment.map((d) => d.name)),
        },
      );
      const assignments = parseAssignments(plan.conclusion);
      for (const d of needAssignment) {
        const assigned = assignments.get(d.name);
        if (assigned) {
          objectives.set(d.index, assigned);
          await emit({
            from: leaderName,
            to: d.name,
            kind: "assignment",
            content: assigned,
          });
        }
      }
      const unassigned = needAssignment.filter((d) => !objectives.has(d.index));
      if (unassigned.length > 0) {
 // Fall back to the team objective for unassigned members, and note
 // the substitution in `notes`.
        notes.push(
          `leader did not produce an assignment for ${unassigned
            .map((d) => d.name)
            .join(", ")}; they received the team objective instead`,
        );
        for (const d of unassigned) objectives.set(d.index, objective);
      }
    } else if (needAssignment.length > 0) {
      for (const d of needAssignment) objectives.set(d.index, objective);
    }

    // --- optional task_board seeding ------------------------------------
    // When team_board is on, seed the shared board with one task per doer,
    // pre-claimed by that member, so a long team can coordinate mid-run via the
    // existing task_board tool (claim / update / complete). Off by default:
    // most short teams just run their assignments once and never need the board.
    if (spec.team_board === true && deps.projectStateDir) {
      const { TaskBoard } = await import("./taskBoard.js");
      const board = new TaskBoard(deps.projectStateDir);
      for (const d of doers) {
        const title = `${d.name}: ${objectives.get(d.index) ?? objective}`.slice(0, 200);
        const created = await board.create(title, d.member.objective?.trim() || undefined);
        // Pre-claim for the assigned member so ownership is explicit; a worker
        // can still update/complete it, or create further tasks, as it runs.
        if (created.ok && created.task) {
          await board.claim(created.task.id, d.name);
        }
      }
      await emit({
        from: "team",
        to: "all",
        kind: "status",
        content: `seeded the task board with ${doers.length} task(s)`,
      });
    }

 // --- members in parallel --------------------------------------------
    // Git evidence: snapshot the worktree dirty set before/after each member and
    // attribute the delta, so bash-only writes feed conflict detection. Under
    // parallelism attribution is conservative (may over-report to both — the
    // safe direction). No git / not a repo → tool-path evidence only.
    const evidenceCwd = isolation === "shared" ? memberCwd : deps.cwd;
    const memberRepoRoot = isolation === "per-member" ? null : await resolveRepoRoot(evidenceCwd);
    // Under per-member isolation the merge engine computes every member's real
    // change set from git itself — the dirty-set delta below would misattribute
    // across private checkouts, so it only runs for shared/none modes.
    const gitEvidence = isolation !== "per-member" && memberRepoRoot !== null;
    if (!gitEvidence && isolation !== "per-member") {
      notes.push(
        "git evidence unavailable (members ran outside a git repo); conflict detection used " +
          "write-tool paths only, so files changed via bash/sed may be under-reported",
      );
    }
    // Capture the git dirty-set baseline once before any member runs, so every
    // member diffs against the same starting point regardless of parallel scheduling.
    const baseline = gitEvidence ? await gitTouchedFiles(evidenceCwd) : new Set<string>();
    const results = await Promise.all(
      doers.map(async (d): Promise<TeamMemberResult> => {
        const memberObjective = objectives.get(d.index) ?? objective;
        const filesTouched = new Set<string>();
        const onEvent = (e: Event): void => {
          if (e.type === "tool_call") {
            const p = writtenPath(e.name, e.input);
            if (p) filesTouched.add(p);
          }
        };
        const before = baseline;
        const memberSpec = runSpec(d.member, d.name, memberObjective, memberWorktreeCwd(d.index), onEvent);
        const memberSessionId = memberSpec.ownerId;
        // Relay inner events live so the parent ledger/background center can
        // observe member progress; file-conflict tracking stays on the
        // adopted-attempt onEvent callback.
        memberSpec.onLiveEvent = (event) => {
          void emitSubagent(d.index, memberSpec, { event });
        };
        await emit({
          from: "team",
          to: d.name,
          kind: "status",
          content: `started (${d.member.agent_type ?? d.member.role})`,
        });
        void emitSubagent(d.index, memberSpec, { state: "running" });
        const collectGitDelta = async (): Promise<void> => {
          if (!gitEvidence) return;
          const after = await gitTouchedFiles(evidenceCwd);
          for (const f of after) {
            if (!before.has(f)) filesTouched.add(f);
          }
        };
        try {
          const r = await runMember(deps, memberSpec);
          await collectGitDelta();
          await emit({
            from: d.name,
            to: hasLeader ? names[leaderIndex]! : "all",
            kind: "conclusion",
            content: r.conclusion,
          });
          await emitSubagent(d.index, memberSpec, {
            state: r.ok ? "ok" : "failed",
            summary: r.conclusion,
            steps: r.steps,
          });
          return {
            name: d.name,
            role: d.member.role,
            objective: memberObjective,
            conclusion: r.conclusion,
            steps: r.steps,
            ok: r.ok,
            sessionId: r.sessionId ?? memberSessionId,
            filesTouched: [...filesTouched],
          };
        } catch (err) {
          await collectGitDelta();
          const message = (err as Error).message;
          const failureKind: "cancelled" | "timeout" | "failed" =
            err instanceof SubagentTimeoutError
              ? "timeout"
              : deps.signal?.aborted
                ? "cancelled"
                : "failed";
          await emit({
            from: d.name,
            to: hasLeader ? names[leaderIndex]! : "all",
            kind: "conclusion",
            content: `FAILED (${failureKind}): ${message}`,
          });
          await emitSubagent(d.index, memberSpec, {
            state: failureKind === "failed" ? "failed" : "interrupted",
            summary: `FAILED (${failureKind}): ${message}`,
            steps: 0,
          });
          return {
            name: d.name,
            role: d.member.role,
            objective: memberObjective,
            conclusion: `FAILED (${failureKind}): ${message}`,
            steps: 0,
            ok: false,
            failureKind,
            sessionId: memberSessionId,
            filesTouched: [...filesTouched],
          };
        }
      }),
    );

 // --- file-level merge (per-member isolation) -------------------------
    // Snapshot every private worktree (preserving even failed members' work
    // on their branches), then merge the real git change sets into one
    // integration worktree. Mechanical and agent-free — deterministic.
    if (isolation === "per-member" && memberWorktrees.size > 0) {
      const inputs: Array<{ name: string; worktree: WorktreeHandle; commitSha?: string }> = [];
      for (const [index, wt] of memberWorktrees) {
        const snap = await snapshotMember(index, wt);
        if (snap.error) {
          notes.push(
            `member ${names[index]} worktree snapshot failed (${snap.error}); ` +
              `its checkout was left at ${wt.path} to avoid losing work`,
          );
          continue;
        }
        inputs.push({ name: names[index]!, worktree: wt, ...(snap.commitSha ? { commitSha: snap.commitSha } : {}) });
      }
      if (inputs.length > 0) {
        fileMerge = await mergeMemberWorktrees(inputs, { cwd: deps.cwd, label: "team-merge" });
        if (!fileMerge.ok) {
          notes.push(
            `file merge failed (${fileMerge.error ?? "unknown"}); member branches keep every member's full work`,
          );
        } else {
          const auto = fileMerge.outcomes.filter((o) => o.resolution === "auto-merged").length;
          const single = fileMerge.outcomes.filter((o) => o.resolution === "single-member").length;
          await emit({
            from: "team",
            to: "all",
            kind: "status",
            content:
              `file merge: ${fileMerge.outcomes.length} file(s) integrated ` +
              `(${single} single-member, ${auto} auto-merged, ${fileMerge.conflicts.length} conflicted)`,
          });
        }
      }
    }

 // --- conflict detection ---------------------------------------------
    // With a real merge, conflicts are the merge engine's structured verdicts
    // (identical edits and disjoint hunks are NOT conflicts — they merged).
    // Otherwise fall back to name-level write overlap.
    const conflicts: TeamConflict[] =
      fileMerge?.ok === true
        ? fileMerge.conflicts.map((c) => ({
            file: c.path,
            members: [...c.members].sort(),
            resolution: c.resolution as TeamConflict["resolution"],
          }))
        : detectConflicts(results);
    if (conflicts.length > 0) {
      await emit({
        from: "team",
        to: "all",
        kind: "conflict",
        content:
          `${conflicts.length} file(s) in conflict after the merge:\n` +
          conflicts
            .map((c) => `- ${c.file}: ${c.members.join(", ")}${c.resolution ? ` (${c.resolution})` : ""}`)
            .join("\n"),
      });
    }

 // --- merge -----------------------------------------------------------
    // The conclusions-merge agent runs in the integration worktree when one
    // exists, so it reads the final merged state — not one member's slice.
    const mergeCwd = fileMerge?.worktree?.path ?? memberCwd;
    const merged = await mergeResults(
      strategy,
      { objective, results, conflicts, notes, hasLeader, leaderIndex, names, spec },
      deps,
      mergeCwd,
      runSpec,
    );
    await emit({
      from: hasLeader ? names[leaderIndex]! : "team",
      to: "all",
      kind: "summary",
      content: merged.summary,
    });

    let worktreeInfo: TeamRunResult["worktree"];
    if (fileMerge?.ok === true && fileMerge.worktree) {
      // Per-member mode: the integration worktree IS the deliverable. Already
      // committed by the merge engine — remove the checkout, keep the branch.
      worktreeInfo = {
        path: fileMerge.worktree.path,
        branch: fileMerge.worktree.branch,
        diffStat: fileMerge.diffStat ?? "",
        ...(fileMerge.commitSha ? { commitSha: fileMerge.commitSha } : {}),
        branchKept: true,
        worktreeRemoved: true,
      };
    } else if (worktree) {
      worktreeSnapshot = await snapshotWorktreeChanges(worktree, {
        message: "codepilot: snapshot team worktree",
      });
      if (worktreeSnapshot.error) {
        notes.push(
          `shared worktree snapshot failed (${worktreeSnapshot.error}); the checkout was left at ${worktree.path} to avoid losing work`,
        );
      }
      worktreeInfo = {
        path: worktree.path,
        branch: worktree.branch,
        diffStat: worktreeSnapshot.diffStat,
        ...(worktreeSnapshot.commitSha ? { commitSha: worktreeSnapshot.commitSha } : {}),
        branchKept: worktreeSnapshot.changed,
        worktreeRemoved: worktreeSnapshot.error === undefined,
      };
    }

    return {
      members: results,
      conflicts,
      summary: merged.summary,
      mergeStrategy: merged.strategy,
      worktree: worktreeInfo,
      ...(fileMerge
        ? {
            fileMerge: {
              outcomes: fileMerge.outcomes.map((o) => ({
                path: o.path,
                members: o.members,
                resolution: o.resolution as string,
              })),
              ...(fileMerge.error ? { error: fileMerge.error } : {}),
            },
          }
        : {}),
      notes: [...notes, ...(fileMerge?.notes ?? []), ...merged.notes],
    };
  } finally {
    // Member worktrees: snapshot-then-remove, preserving branches with work.
    // The merge already consumed their commits (shared object store), so this
    // cleanup is safe even when it runs before a failed merge — the commits
    // the merge needed live on the kept branches either way.
    for (const [index, wt] of memberWorktrees) {
      const snap = await snapshotMember(index, wt);
      if (!snap.error) {
        await removeWorktree(wt, { keepBranch: snap.changed }).catch(() => undefined);
      }
    }
    // Integration worktree: everything in it is committed (the merge engine
    // commits before returning), so the directory is disposable — the branch
    // is the deliverable.
    if (fileMerge?.worktree) {
      await removeWorktree(fileMerge.worktree, { keepBranch: true }).catch(() => undefined);
    }
    if (worktree) {
      // Snapshot even on exceptional exits before removing the checkout. If
      // preservation fails, keep the directory: deleting it would destroy the
      // only copy of the team's work.
      worktreeSnapshot ??= await snapshotWorktreeChanges(worktree, {
        message: "codepilot: snapshot team worktree",
      }).catch((err) => ({
        changed: true,
        snapshotCreated: false,
        diffStat: "",
        error: (err as Error).message ?? String(err),
      }));
      if (!worktreeSnapshot.error) {
        await removeWorktree(worktree, { keepBranch: worktreeSnapshot.changed }).catch(() => undefined);
      }
    }
  }
}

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

async function mergeResults(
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

/** Run one member through the shared semaphore, when there is one. */
async function runMember(
  deps: TeamRunDeps,
  spec: SubagentRunSpec,
): Promise<SubagentRunResult> {
  // Link the team/parent abort into a member-local controller. A timeout or a
  // failed member must not cancel siblings, while parent cancellation still
  // propagates to every in-flight member.
  const memberAbort = new AbortController();
  const unlink = linkAbortSignal(spec.signal, memberAbort);
  try {
    const memberSpec = { ...spec, signal: memberAbort.signal };
    const r = deps.semaphore
      ? await deps.semaphore.withPermit(() => deps.runner.run(memberSpec), {
          signal: memberAbort.signal,
          timeoutMs: deps.subagentTimeoutMs,
          onTimeout: () => memberAbort.abort(),
        })
      : await withSubagentTimeout(
          () => deps.runner.run(memberSpec),
          deps.subagentTimeoutMs,
          () => memberAbort.abort(),
        );
    // Same rollup as `task`: child tokens stay separate until the member ends.
    emitParentUsage(deps.emitEvent, r.usage);
    return r;
  } finally {
    unlink();
  }
}

function firstObjective(spec: TeamSpec): string | undefined {
  for (const m of spec.members) {
    const o = m.objective?.trim();
    if (o) return o;
  }
  return undefined;
}

function conflictFooter(conflicts: TeamConflict[]): string {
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
function extractJson(text: string): unknown {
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

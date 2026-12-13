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
} from "./subagentPrimitives.js";
import type { Event, TeamMessageEvent, UsageAttribution } from "@codepilot/contracts/events.js";
import {
  createWorktree,
  removeWorktree,
  snapshotWorktreeChanges,
  gitTouchedFiles,
  resolveRepoRoot,
  type WorktreeHandle,
  type WorktreeSnapshotResult,
} from "@codepilot/gitops/worktree.js";
import { mergeMemberWorktrees, type TeamFileMergeResult } from "./teamMerge.js";
import { registerTeamPeer, teamPeerNames, unregisterTeam } from "./teamPeerBus.js";
import { runLeaderTriage } from "./teamTriage.js";
import {
  concatSummary,
  conflictFooter,
  firstObjective,
  parseAssignments,
  parseVote,
} from "./teamRender.js";
export { concatSummary, parseAssignments, parseVote, renderTeamResult } from "./teamRender.js";
export type { TeamVote } from "./teamRender.js";
import { setupTeamWorkspace, type TeamWorkspace } from "./teamWorkspace.js";
import {
  detectConflicts,
  mergeResults,
  writtenPath,
} from "./teamOutcome.js";
import {
  assignmentSchema,
  decomposePrompt,
  summaryPrompt,
  VOTE_SCHEMA,
  votePrompt,
} from "./teamPrompts.js";
import {
  MERGE_STRATEGIES,
  nameMembers,
  TEAM_ROLES,
  validateTeam,
} from "./teamSpec.js";
import type {
  MergeStrategy,
  TeamConflict,
  TeamMemberResult,
  TeamMemberSpec,
  TeamRole,
  TeamRunDeps,
  TeamRunResult,
  TeamSpec,
} from "./teamSpec.js";

export {
  detectConflicts,
  writtenPath,
} from "./teamOutcome.js";
export {
  MERGE_STRATEGIES,
  nameMembers,
  TEAM_ROLES,
  validateTeam,
} from "./teamSpec.js";
export type {
  MergeStrategy,
  TeamConflict,
  TeamMemberResult,
  TeamMemberSpec,
  TeamRole,
  TeamRunDeps,
  TeamRunResult,
  TeamSpec,
} from "./teamSpec.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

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
  const teamId = `team_${randomUUID()}`;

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
      usage?: SubagentRunResult["usage"];
      agentType?: string;
      model?: string;
      teamRole?: string;
      teamMember?: string;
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
    mailbox: { items: [] },
 // Leaders plan and summarise; they never need write access.
    agentType: member.agent_type ?? (member.role === "leader" ? "explore" : "worker"),
    tools: member.tools,
    model: member.model,
    maxSteps: member.maxSteps,
    depth: deps.depth,
    onEvent,
    signal: deps.signal,
    parentSpan: deps.parentSpan,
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
  const workspace: TeamWorkspace = await setupTeamWorkspace({
    spec,
    cwd: deps.cwd,
    names,
    notes,
    emit,
  });
  const isolation = workspace.isolation;
  let worktree: WorktreeHandle | null = workspace.worktree; // shared mode: the one shared checkout
  const memberCwd = workspace.memberCwd;
  /** per-member mode: doer index → that member's private worktree. */
  const memberWorktrees = workspace.memberWorktrees;
  let worktreeSnapshot: WorktreeSnapshotResult | undefined;
  const memberWorktreeCwd = (index: number): string =>
    memberWorktrees.get(index)?.path ?? (isolation === "shared" ? memberCwd : deps.cwd);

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
      const leaderSpec = {
        ...runSpec(
          leader,
          leaderName,
          decomposePrompt(objective, roster),
          isolation === "shared" ? memberCwd : deps.cwd,
        ),
        outputSchema: assignmentSchema(needAssignment.map((d) => d.name)),
      };
      const plan = await runMember(
        deps,
        leaderSpec,
        {
          kind: "subagent",
          ...(deps.parentToolCallId ? { parentToolCallId: deps.parentToolCallId } : {}),
          subagentSessionId: leaderSpec.ownerId,
          teamRole: leader.role,
          teamMember: leaderName,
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
    // When team_board is on, seed the shared board with one OPEN task per doer,
    // so a long team can coordinate mid-run via the task_board tool
    // (claim / update / complete / release). Off by default: most short teams
    // just run their assignments once and never need the board. Do not
    // pre-claim: the tool stamps ownership with the member's session id (not
    // its display name), so a pre-claimed task could never be completed by the
    // member itself. Each member claims its own task atomically when it
    // starts — the task id is embedded in its objective below.
    const boardTaskIds = new Map<number, string>();
    if (spec.team_board === true && deps.projectStateDir) {
      const { TaskBoard } = await import("./taskBoard.js");
      const board = new TaskBoard(deps.projectStateDir);
      for (const d of doers) {
        const title = `${d.name}: ${objectives.get(d.index) ?? objective}`.slice(0, 200);
        const created = await board.create(title, d.member.objective?.trim() || undefined);
        if (created.ok && created.task) {
          boardTaskIds.set(d.index, created.task.id);
        }
      }
      await emit({
        from: "team",
        to: "all",
        kind: "status",
        content: `seeded the task board with ${boardTaskIds.size} task(s)`,
      });
    }
    const withBoardHint = (index: number, name: string, text: string): string => {
      const taskId = boardTaskIds.get(index);
      if (!taskId) return text;
      return (
        text +
        `\n\nCoordination: you are "${name}" on the shared task board. Your assigned ` +
        `task is ${taskId} — claim it first (task_board action=claim), post progress with ` +
        `action=update, complete it when done (action=complete). List the board before ` +
        `editing paths a peer may own; release the claim if you cannot finish.`
      );
    };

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
        const boardObjective = withBoardHint(d.index, d.name, objectives.get(d.index) ?? objective);
        // Every member — board-backed or not — learns its teammates' names and
        // the peer-messaging lane. Self is excluded from the roster.
        const peers = names.filter((n) => n !== d.name);
        const memberObjective =
          peers.length > 0
            ? boardObjective +
              `\n\nTeammates: ${peers.join(", ")}. Message any of them directly with ` +
              `team_message (to=<name>); the message lands in their mailbox mid-run.`
            : boardObjective;
        const filesTouched = new Set<string>();
        const onEvent = (e: Event): void => {
          if (e.type === "tool_call") {
            const p = writtenPath(e.name, e.input);
            if (p) filesTouched.add(p);
          }
        };
        const before = baseline;
        const memberSpec = runSpec(d.member, d.name, memberObjective, memberWorktreeCwd(d.index), onEvent);
        if (memberSpec.mailbox) {
          registerTeamPeer(teamId, d.name, memberSpec.ownerId ?? "", memberSpec.mailbox);
        }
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
          const r = await runMember(deps, memberSpec, {
            kind: "subagent",
            ...(deps.parentToolCallId ? { parentToolCallId: deps.parentToolCallId } : {}),
            subagentSessionId: memberSpec.ownerId,
            teamRole: d.member.role,
            teamMember: d.name,
          });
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
            usage: r.usage,
            agentType: r.agentType,
            model: r.model,
            teamRole: d.member.role,
            teamMember: d.name,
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

 // --- leader triage: one recovery round for failed assignments -----------
    // After the join — before the merge consumes results — the leader reviews
    // each failed member and may respawn its assignment once (teamTriage.ts).
    if (hasLeader) {
      await runLeaderTriage({
        deps,
        objective,
        spec,
        leaderIndex,
        names,
        doers,
        objectives,
        results,
        teamId,
        notes,
        isolation,
        memberCwd,
        memberWorktreeCwd,
        emit,
        runSpec,
        runMember,
      });
    }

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
      runMember,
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
    unregisterTeam(teamId);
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

/** Run one member through the shared semaphore, when there is one. */
async function runMember(
  deps: TeamRunDeps,
  spec: SubagentRunSpec,
  attribution?: Omit<UsageAttribution, "agentType" | "model">,
): Promise<SubagentRunResult> {
  // Link the team/parent abort into a member-local controller. A timeout or a
  // failed member must not cancel siblings, while parent cancellation still
  // propagates to every in-flight member.
  const memberAbort = new AbortController();
  const unlink = linkAbortSignal(spec.signal, memberAbort);
  try {
    const memberSpec = { ...spec, signal: memberAbort.signal };
    const execPromise: Promise<SubagentRunResult> = deps.semaphore
      ? deps.semaphore.withPermit(() => deps.runner.run(memberSpec), {
          signal: memberAbort.signal,
          timeoutMs: deps.subagentTimeoutMs,
          onTimeout: () => memberAbort.abort(),
        })
      : withSubagentTimeout(
          () => deps.runner.run(memberSpec),
          deps.subagentTimeoutMs,
          () => memberAbort.abort(),
        );
    if (deps.onMemberLaunch && spec.ownerId && spec.mailbox) {
      try {
        deps.onMemberLaunch({
          ownerId: spec.ownerId,
          objective: spec.objective,
          mailbox: spec.mailbox,
          controller: memberAbort,
          done: execPromise,
        });
      } catch {
        /* a registry listener must not break the member run */
      }
    }
    const r = await execPromise;
    // Same rollup as `task`: child tokens stay separate until the member ends.
    await emitParentUsage(deps.emitEvent, r.usage, attribution && {
      ...attribution,
      ...(r.agentType ? { agentType: r.agentType } : {}),
      ...(r.model ? { model: r.model } : {}),
    });
    return r;
  } finally {
    unlink();
  }
}

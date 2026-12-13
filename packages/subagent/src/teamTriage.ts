// Leader triage: the post-join supervision round. After all members settle
// and before the merge consumes their results, the leader reviews each failed
// member and decides per assignment: respawn once with the failure context,
// or accept the loss. Exactly one round — a respawned member's failure is
// terminal, so triage cannot loop. Everything here is fail-soft: leader
// errors, hallucinated member names, and recovery throws degrade to the
// pre-triage behavior rather than breaking the team.

import type { TeamMemberResult, TeamMemberSpec, TeamRunDeps } from "./teamSpec.js";
import type { TeamMessageEvent } from "@codepilot/contracts/events.js";
import type { SubagentRunSpec, SubagentRunResult } from "./subagentPrimitives.js";
import { triagePrompt, TRIAGE_SCHEMA } from "./teamPrompts.js";
import { parseTriage } from "./teamRender.js";
import { registerTeamPeer } from "./teamPeerBus.js";

interface TriageContext {
  deps: TeamRunDeps;
  objective: string;
  spec: { members: TeamMemberSpec[] };
  leaderIndex: number;
  names: string[];
  doers: Array<{ member: TeamMemberSpec; name: string; index: number }>;
  objectives: Map<number, string>;
  results: TeamMemberResult[];
  teamId: string;
  notes: string[];
  isolation: "per-member" | "shared" | "none";
  memberCwd: string;
  memberWorktreeCwd: (index: number) => string;
  emit: (msg: Omit<TeamMessageEvent, "type" | "timestamp">) => Promise<void>;
  runSpec: (
    member: TeamMemberSpec,
    name: string,
    memberObjective: string,
    cwd: string,
  ) => SubagentRunSpec;
  runMember: (deps: TeamRunDeps, spec: SubagentRunSpec) => Promise<SubagentRunResult>;
}

/** Run the triage round in place: mutates ctx.results (respawned entries
 * replace failures) and appends audit lines to ctx.notes. */
export async function runLeaderTriage(ctx: TriageContext): Promise<void> {
  const { deps } = ctx;
  if (deps.signal?.aborted) return;
  const failedRows = ctx.results
    .map((r) => ({ r, d: ctx.doers.find((x) => x.name === r.name) }))
    .filter((x): x is { r: TeamMemberResult; d: { member: TeamMemberSpec; name: string; index: number } } =>
      x.d !== undefined && !x.r.ok && x.r.failureKind !== "cancelled",
    );
  if (failedRows.length === 0) return;

  const leader = ctx.spec.members[ctx.leaderIndex]!;
  const leaderName = ctx.names[ctx.leaderIndex]!;
  try {
    await ctx.emit({
      from: "team",
      to: leaderName,
      kind: "status",
      content: `triaging ${failedRows.length} failed assignment(s)`,
    });
    const triage = await ctx.runMember(
      deps,
      {
        ...ctx.runSpec(
          leader,
          leaderName,
          triagePrompt(
            ctx.objective,
            failedRows.map((x) => ({
              name: x.d.name,
              objective: ctx.objectives.get(x.d.index) ?? x.r.objective,
              conclusion: x.r.conclusion,
            })),
          ),
          ctx.isolation === "shared" ? ctx.memberCwd : ctx.deps.cwd,
        ),
        outputSchema: TRIAGE_SCHEMA,
      },
    );
    const validNames = new Set(failedRows.map((x) => x.d.name));
    const decisions = parseTriage(triage.conclusion, validNames);
    for (const decision of decisions) {
      const row = failedRows.find((x) => x.d.name === decision.member)!;
      await ctx.emit({
        from: leaderName,
        to: decision.member,
        kind: "status",
        content:
          (decision.respawn ? "respawning assignment" : "accepting the loss") +
          (decision.note ? `: ${decision.note}` : ""),
      });
      if (!decision.respawn || deps.signal?.aborted) continue;
      // Recovery run: same member spec, original assignment plus the failure
      // context so the fresh member builds on what is known.
      const recoveryObjective =
        (ctx.objectives.get(row.d.index) ?? row.r.objective) +
        `\n\n[recovery] A previous attempt at this assignment failed with: ` +
        `${row.r.conclusion.slice(0, 600)}\nBuild on any partial progress; do not repeat the failing approach blindly.`;
      const recoverySpec = ctx.runSpec(row.d.member, row.d.name, recoveryObjective, ctx.memberWorktreeCwd(row.d.index));
      if (recoverySpec.mailbox) {
        registerTeamPeer(ctx.teamId, row.d.name, recoverySpec.ownerId ?? "", recoverySpec.mailbox);
      }
      try {
        const rr = await ctx.runMember(deps, recoverySpec);
        const replaced: TeamMemberResult = {
          name: row.d.name,
          role: row.d.member.role,
          objective: recoveryObjective,
          conclusion: rr.conclusion,
          steps: rr.steps,
          ok: rr.ok,
          sessionId: rr.sessionId ?? recoverySpec.ownerId ?? row.r.sessionId,
          filesTouched: row.r.filesTouched,
        };
        const at = ctx.results.findIndex((r) => r.name === row.d.name);
        if (at >= 0) ctx.results[at] = replaced;
        await ctx.emit({
          from: row.d.name,
          to: leaderName,
          kind: "conclusion",
          content: `[recovery ${rr.ok ? "ok" : "failed"}] ${rr.conclusion}`,
        });
        ctx.notes.push(
          `member ${row.d.name} was respawned after ${row.r.failureKind ?? "failure"}; ` +
            `recovery ${rr.ok ? "succeeded" : "also failed — loss accepted"}`,
        );
      } catch (recoveryErr) {
        ctx.notes.push(
          `recovery run for ${row.d.name} threw (${(recoveryErr as Error).message}); original failure stands`,
        );
      }
    }
  } catch (triageErr) {
    // Triage is best-effort supervision: its failure must never break the
    // team — the original results simply stand.
    ctx.notes.push(`leader triage failed (${(triageErr as Error).message}); original failures stand`);
  }
}

// Leader triage: after the parallel join the leader reviews failed members
// and may order ONE recovery round. Covers respawn-replaces-failure,
// accept-the-loss, hallucinated-name rejection, and no-leader passthrough.

import { describe, expect, it } from "vitest";

import { taskTool, type SubagentRunSpec, type SubagentRunResult } from "@codepilot/subagent/task.js";

function ctx() {
  return { cwd: "/tmp", subagentDepth: 0 } as never;
}

interface ScriptedRun {
  match: RegExp;
  result?: SubagentRunResult;
  throw?: Error;
}

function scriptedRunner(script: ScriptedRun[], log: SubagentRunSpec[]) {
  return {
    async run(spec: SubagentRunSpec): Promise<SubagentRunResult> {
      log.push(spec);
      for (const s of script) {
        if (s.match.test(spec.objective)) {
          if (s.throw) throw s.throw;
          return s.result!;
        }
      }
      return {
        conclusion: `did: ${spec.objective.slice(0, 60)}`,
        steps: 1,
        ok: true,
      };
    },
  };
}

const TEAM = {
  objective: "ship the feature",
  team: [
    { role: "leader", name: "lead" },
    { role: "worker", name: "alpha", objective: "build alpha" },
    { role: "worker", name: "beta", objective: "build beta" },
  ],
  merge_strategy: "leader_summary",
} as never;

describe("leader triage after the join", () => {
  it("respawns a failed assignment the leader flags; the recovery result replaces the failure", async () => {
    const log: SubagentRunSpec[] = [];
    const script: ScriptedRun[] = [
      // Recovery objectives contain the original assignment text — the
      // recovery rule must match before the member-throw rule consumes it.
      // The triage prompt quotes the failed assignments — its rule must
      // precede the member-throw rules or it is consumed by them.
      {
        match: /These members FAILED/,
        result: {
          conclusion: '{"decisions":[{"member":"alpha","respawn":true,"note":"flake — retry"}]}',
          steps: 1,
          ok: true,
        },
      },
      {
        match: /\[recovery\]/,
        result: { conclusion: "alpha rebuilt cleanly", steps: 3, ok: true },
      },
      { match: /build alpha/, throw: new Error("transient flake") },
    ];
    taskTool.runner = scriptedRunner(script, log) as never;
    taskTool.admission = undefined;
    const r = await taskTool.execute({ ...TEAM } as never, ctx());
    expect(r.isError).toBeFalsy();
    // The failure no longer surfaces as failure — the recovery conclusion won.
    expect(r.content).toMatch(/alpha rebuilt cleanly/);
    expect(r.content).not.toMatch(/transient flake/);
    // A recovery run actually happened with the failure context attached.
    const recovery = log.find((s) => s.objective.includes("[recovery]"));
    expect(recovery).toBeTruthy();
    expect(recovery!.objective).toMatch(/transient flake/);
  });

  it("accepts the loss when the leader says no — original failure stands", async () => {
    const log: SubagentRunSpec[] = [];
    const script: ScriptedRun[] = [
      {
        match: /These members FAILED/,
        result: {
          conclusion: '{"decisions":[{"member":"alpha","respawn":false,"note":"impossible as specced"}]}',
          steps: 1,
          ok: true,
        },
      },
      { match: /build alpha/, throw: new Error("fundamental dead-end") },
    ];
    taskTool.runner = scriptedRunner(script, log) as never;
    taskTool.admission = undefined;
    const r = await taskTool.execute({ ...TEAM } as never, ctx());
    expect(r.isError).toBeFalsy();
    expect(log.every((s) => !s.objective.includes("[recovery]"))).toBe(true);
    expect(r.content).toMatch(/1\/2 members succeeded|alpha/);
  });

  it("ignores triage decisions naming members that did not fail", async () => {
    const log: SubagentRunSpec[] = [];
    const script: ScriptedRun[] = [
      {
        match: /These members FAILED/,
        result: {
          // beta never failed — a respawn decision for it is hallucination.
          conclusion: '{"decisions":[{"member":"beta","respawn":true}]}',
          steps: 1,
          ok: true,
        },
      },
      { match: /build alpha/, throw: new Error("boom") },
    ];
    taskTool.runner = scriptedRunner(script, log) as never;
    taskTool.admission = undefined;
    await taskTool.execute({ ...TEAM } as never, ctx());
    // Member-run objectives START with the assignment; the merge-summary
    // prompt merely quotes it mid-text. startsWith isolates beta's own runs.
    const betaRuns = log.filter((s) => s.objective.startsWith("build beta") || s.objective.includes("[recovery]"));
    expect(betaRuns).toHaveLength(1);
    expect(log.every((s) => !s.objective.includes("[recovery]"))).toBe(true);
  });

  it("never triages without a leader — failures pass straight through", async () => {
    const log: SubagentRunSpec[] = [];
    const script: ScriptedRun[] = [{ match: /work a/, throw: new Error("nope") }];
    taskTool.runner = scriptedRunner(script, log) as never;
    taskTool.admission = undefined;
    const r = await taskTool.execute(
      {
        objective: "g",
        team: [
          { role: "worker", name: "w1", objective: "work a" },
          { role: "worker", name: "w2", objective: "work b" },
        ],
      } as never,
      ctx(),
    );
    expect(r.isError).toBeFalsy();
    expect(log.every((s) => !/These members FAILED/.test(s.objective))).toBe(true);
    expect(log.every((s) => !s.objective.includes("[recovery]"))).toBe(true);
  });

  it("triage failure itself is fail-soft — original results stand", async () => {
    const log: SubagentRunSpec[] = [];
    const script: ScriptedRun[] = [
      { match: /These members FAILED/, throw: new Error("leader boom") },
      { match: /build alpha/, throw: new Error("member boom") },
    ];
    taskTool.runner = scriptedRunner(script, log) as never;
    taskTool.admission = undefined;
    const r = await taskTool.execute({ ...TEAM } as never, ctx());
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/member boom|alpha/);
  });
});

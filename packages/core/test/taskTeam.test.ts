// `task` tool team mode: schema, mode exclusivity, and
// the wiring from ToolContext.emitEvent to team_message events.

import { describe, expect, it } from "vitest";

import { taskBatchTool, taskTeamTool, taskTool, type SubagentRunSpec } from "@codepilot/subagent/task.js";
import type { Event } from "../src/types.js";

function mockRunner(conclusions: Array<{ match: RegExp; text: string }> = []) {
  const specs: SubagentRunSpec[] = [];
  return {
    specs,
    runner: {
      async run(spec: SubagentRunSpec) {
        specs.push(spec);
        for (const c of conclusions) {
          if (c.match.test(spec.objective)) return { conclusion: c.text, steps: 1, ok: true };
        }
        return { conclusion: `did: ${spec.objective}`, steps: 1, ok: true };
      },
    },
  };
}

function ctx(extra: Record<string, unknown> = {}) {
  return { cwd: "/tmp", subagentDepth: 0, ...extra } as never;
}

describe("task tool — team mode", () => {
  it("runs a team and returns the merged report", async () => {
    const mock = mockRunner();
    taskTool.runner = mock.runner;
    taskTool.admission = undefined;
    const events: Event[] = [];
    const r = await taskTool.execute(
      {
        objective: "migrate the config loader",
        team: [
          { role: "worker", name: "fe", objective: "update the callers" },
          {
            role: "specialist",
            name: "sec",
            objective: "audit the new parser",
          },
        ],
      } as never,
      ctx({ emitEvent: (e: Event) => void events.push(e) }),
    );

    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/Team finished: 2\/2 members succeeded/);
    expect(r.content).toMatch(/update the callers/);
    expect(r.content).toMatch(/audit the new parser/);
    // Members run one level deeper than the caller.
    expect(mock.specs.every((s) => s.depth === 1)).toBe(true);
    // Team traffic reached the host as team_message events.
    const team = events.filter((e) => e.type === "team_message");
    expect(team.length).toBeGreaterThanOrEqual(3);
  });

  it("runs team mode through the deferred task_team tool", async () => {
    const mock = mockRunner();
    taskTeamTool.runner = mock.runner;
    taskTeamTool.admission = undefined;
    try {
      const r = await taskTeamTool.execute(
        { objective: "g", team: [{ role: "worker", objective: "work" }] },
        ctx(),
      );
      expect(r.isError).toBeFalsy();
      expect(r.content).toMatch(/1\/1 members succeeded/);
    } finally {
      taskTeamTool.runner = undefined;
      taskTeamTool.admission = undefined;
    }
  });

  it("works without an emitEvent channel", async () => {
    const mock = mockRunner();
    taskTool.runner = mock.runner;
    taskTool.admission = undefined;
    const r = await taskTool.execute(
      {
        objective: "g",
        team: [{ role: "worker", objective: "work" }],
      } as never,
      ctx(),
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/1\/1 members succeeded/);
  });

  it("reports an invalid team as a tool error rather than throwing", async () => {
    const mock = mockRunner();
    taskTool.runner = mock.runner;
    taskTool.admission = undefined;
    const r = await taskTool.execute({ objective: "g", team: [{ role: "leader" }] } as never, ctx());
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/team run failed: invalid team: team has only a leader/);
    expect(mock.specs).toHaveLength(0);
  });

  it("keeps team/csv orchestration in deferred tools separate from base task", () => {
    const parseTask = (v: unknown) => taskTool.inputSchema.safeParse(v);
    const parseTeam = (v: unknown) => taskTeamTool.inputSchema.safeParse(v);
    const parseBatch = (v: unknown) => taskBatchTool.inputSchema.safeParse(v);
    expect(taskTool.exposure).toBe("direct");
    expect(taskTeamTool.exposure).toBe("deferred");
    expect(taskBatchTool.exposure).toBe("deferred");
    expect(parseTask({ objective: "g" }).success).toBe(true);
    // Legacy advanced-mode keys on `task` must fail loudly rather than being
    // stripped and silently downgraded to a single-task dispatch.
    for (const legacy of [
      { objective: "g", team: [{ role: "worker", objective: "w" }] },
      { csv: "name,lang\nalpha,ts" },
      { objective: "g", merge_strategy: "voting" },
    ]) {
      const parsed = parseTask(legacy);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.message).toMatch(/task_team|task_batch/);
      }
    }
    expect(parseTeam({ objective: "g", team: [{ role: "worker", objective: "w" }] }).success).toBe(true);
    // Team mode without an objective is allowed when members carry their own.
    expect(parseTeam({ team: [{ role: "worker", objective: "w" }] }).success).toBe(true);
    expect(parseTeam({ objective: "g", team: [] }).success).toBe(false);
    expect(parseTeam({ objective: "g" }).success).toBe(false);
    expect(parseBatch({ csv: "name,lang\nalpha,ts\nbeta,py" }).success).toBe(true);
    expect(parseBatch({ csv: "" }).success).toBe(false);
    expect(parseBatch({ csv: "a,b\n1,2", csv_templat: "typo" }).success).toBe(false);
    expect(parseTeam({ team: [{ role: "worker", objective: "w" }], team_boardd: true }).success).toBe(false);
  });

  it("validates roles and merge strategies", () => {
    const parse = (v: unknown) => taskTeamTool.inputSchema.safeParse(v);
    expect(parse({ objective: "g", team: [{ role: "boss" }] }).success).toBe(false);
    expect(
      parse({
        objective: "g",
        team: [{ role: "worker", objective: "w" }],
        merge_strategy: "mind_meld",
      }).success,
    ).toBe(false);
    expect(
      parse({
        objective: "g",
        team: [{ role: "worker", objective: "w" }],
        merge_strategy: "voting",
        team_isolation: "shared",
      }).success,
    ).toBe(true);
    // Legacy shared_worktree stays a direct-runtime compatibility field only.
    expect(
      parse({
        objective: "g",
        team: [{ role: "worker", objective: "w" }],
        shared_worktree: true,
      }).success,
    ).toBe(false);
  });

  it("still honours the depth guard in team mode", async () => {
    const mock = mockRunner();
    taskTool.runner = mock.runner;
    taskTool.admission = undefined;
    taskTool.maxDepth = 2;
    const r = await taskTool.execute({ objective: "g", team: [{ role: "worker", objective: "w" }] } as never, ctx({ subagentDepth: 2 }));
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/would exceed the max/);
    expect(mock.specs).toHaveLength(0);
  });

  it("attributes team-member cost rollups by role and member name", async () => {
    taskTool.admission = undefined;
    taskTool.runner = {
      async run(spec: SubagentRunSpec) {
        return {
          conclusion: `done: ${spec.objective}`,
          steps: 1,
          ok: true,
          usage: { input: 100, output: 10, costUSD: 0.001 },
          sessionId: spec.ownerId,
          agentType: spec.agentType ?? "worker",
          model: "team-model",
        };
      },
    };
    const events: Event[] = [];
    const r = await taskTool.execute(
      {
        objective: "ship it",
        team: [
          { role: "worker", name: "fe", objective: "ui work" },
          { role: "specialist", name: "sec", objective: "security review" },
        ],
      } as never,
      ctx({
        toolCallId: "team_call",
        emitEvent: (e: Event) => void events.push(e),
      }),
    );
    expect(r.isError).toBeFalsy();

    const rollups = events.filter((e): e is Extract<Event, { type: "usage" }> => e.type === "usage");
    expect(rollups).toHaveLength(2);
    expect(new Set(rollups.map((e) => e.attribution?.teamMember))).toEqual(new Set(["fe", "sec"]));
    expect(new Set(rollups.map((e) => e.attribution?.teamRole))).toEqual(new Set(["worker", "specialist"]));
    expect(rollups.every((e) => e.attribution?.parentToolCallId === "team_call")).toBe(true);
    expect(rollups.every((e) => e.attribution?.model === "team-model")).toBe(true);

    const terminals = events.filter((e): e is Extract<Event, { type: "subagent" }> => e.type === "subagent" && e.state === "ok");
    expect(new Set(terminals.map((e) => e.teamMember))).toEqual(new Set(["fe", "sec"]));
    expect(terminals.every((e) => e.usage?.costUSD === 0.001)).toBe(true);
  });
});

describe("task tool — live sub-agent progress", () => {
  it("tags each sub-agent's live events with the parent call id and index", async () => {
    taskTool.admission = undefined;
    taskTool.runner = {
      async run(spec: SubagentRunSpec) {
        spec.onLiveEvent?.({
          type: "tool_call",
          id: "c1",
          name: "read_file",
          input: { path: spec.objective },
        });
        return {
          conclusion: "done",
          steps: 1,
          ok: !spec.objective.includes("bad"),
        };
      },
    };
    const events: Event[] = [];
    await taskTool.execute(
      { tasks: [{ objective: "a.ts" }, { objective: "bad.ts" }] } as never,
      ctx({
        toolCallId: "call_1",
        emitEvent: (e: Event) => void events.push(e),
      }),
    );
    const sub = events.filter((e): e is Extract<Event, { type: "subagent" }> => e.type === "subagent");
    expect(sub.every((e) => e.parentToolCallId === "call_1")).toBe(true);
    expect(sub.filter((e) => e.index === 0).map((e) => e.state ?? e.event?.type)).toEqual(["running", "tool_call", "ok"]);
    expect(sub.filter((e) => e.index === 1).map((e) => e.state ?? e.event?.type)).toEqual(["running", "tool_call", "failed"]);
  });
  it("carries terminal usage and rollup attribution for fan-out sub-agents", async () => {
    taskTool.admission = undefined;
    taskTool.runner = {
      async run(spec: SubagentRunSpec) {
        return {
          conclusion: "done",
          steps: 1,
          ok: true,
          usage: { input: 120, output: 12, costUSD: 0.002 },
          sessionId: spec.ownerId,
          agentType: spec.agentType ?? "worker",
          model: "child-model",
        };
      },
    };
    const events: Event[] = [];
    await taskTool.execute(
      { tasks: [{ objective: "child work" }] } as never,
      ctx({
        toolCallId: "call_usage",
        emitEvent: (e: Event) => void events.push(e),
      }),
    );

    const terminal = events.find((e): e is Extract<Event, { type: "subagent" }> => e.type === "subagent" && e.state === "ok");
    expect(terminal?.usage).toMatchObject({
      input: 120,
      output: 12,
      costUSD: 0.002,
    });
    expect(terminal?.agentType).toBe("worker");
    expect(terminal?.model).toBe("child-model");

    const rollup = events.find((e): e is Extract<Event, { type: "usage" }> => e.type === "usage");
    expect(rollup?.rollup).toBe(true);
    expect(rollup?.attribution).toMatchObject({
      kind: "subagent",
      parentToolCallId: "call_usage",
      agentType: "worker",
      model: "child-model",
    });
    expect(rollup?.attribution?.subagentSessionId).toMatch(/^sub_/);
  });
});

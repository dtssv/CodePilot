import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskBatchTool, taskTool, type SubagentRunSpec } from "@codepilot/subagent/task.js";
import { dispatchDetachedSubagent, dispatchDetachedTeam } from "../src/taskDetached.js";
import { BackgroundSubagentRegistry } from "@codepilot/subagent/subagentJobs.js";

vi.mock("../src/taskDetached.js", () => ({
  dispatchDetachedSubagent: vi.fn(async () => ({ content: "detached-single" })),
  dispatchDetachedTeam: vi.fn(async () => ({ content: "detached-team" })),
}));

const singleMock = vi.mocked(dispatchDetachedSubagent);
const teamMock = vi.mocked(dispatchDetachedTeam);

function ctx(extra: Record<string, unknown> = {}) {
  return { cwd: "/tmp", subagentDepth: 0, ...extra } as never;
}

function detachedContext() {
  return {
    stateDir: mkdtempSync(join(tmpdir(), "cp-taskdet-")),
    permissionMode: () => "auto" as const,
    permissionRules: [],
    sandboxSnapshot: {},
    deliveryRoots: () => [],
    enabled: true,
  };
}

describe("task tool control-plane and dispatch edges", () => {
  beforeEach(() => {
    singleMock.mockClear();
    teamMock.mockClear();
  });

  it("control actions fail cleanly without a background registry", async () => {
    const tool = { ...taskTool, backgroundRegistry: undefined };
    const r = await tool.execute({ action: "list" } as never, ctx());
    expect(r.isError).toBe(true);
    expect(r.content).toContain("registry is not available");
  });

  it("fails cleanly when no runner is configured", async () => {
    const tool = { ...taskTool, runner: undefined, admission: undefined };
    const r = await tool.execute({ objective: "do work" } as never, ctx());
    expect(r.isError).toBe(true);
    expect(r.content).toContain("runner not configured");
  });

  it("routes background single dispatch through the detached lane when enabled", async () => {
    const registry = new BackgroundSubagentRegistry();
    const tool = {
      ...taskTool,
      runner: {
        async run() {
          return { conclusion: "in-proc", steps: 1, ok: true };
        },
      },
      backgroundRegistry: registry,
      detachedContext: detachedContext(),
      admission: undefined,
    };
    const r = await tool.execute({ objective: "bg objective", run: "background" } as never, ctx());
    expect(singleMock).toHaveBeenCalledOnce();
    expect(singleMock.mock.calls[0]![0].input.objective).toBe("bg objective");
    expect(r.content).toBe("detached-single");
  });

  it("refuses team background dispatch without a registry", async () => {
    const tool = {
      ...taskTool,
      runner: {
        async run() {
          return { conclusion: "x", steps: 1, ok: true };
        },
      },
      backgroundRegistry: undefined,
      admission: undefined,
    };
    const r = await tool.execute(
      {
        objective: "g",
        run: "background",
        team: [
          { role: "worker", objective: "w1" },
          { role: "worker", objective: "w2" },
        ],
      } as never,
      ctx(),
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain("Background dispatch is not available");
  });

  it("routes team background dispatch through the detached lane when enabled", async () => {
    const registry = new BackgroundSubagentRegistry();
    const tool = {
      ...taskTool,
      runner: {
        async run() {
          return { conclusion: "x", steps: 1, ok: true };
        },
      },
      backgroundRegistry: registry,
      detachedContext: detachedContext(),
      admission: undefined,
    };
    const r = await tool.execute(
      {
        objective: "team goal",
        run: "background",
        team: [
          { role: "leader", objective: "lead" },
          { role: "worker", objective: "work" },
        ],
        merge_strategy: "concat",
      } as never,
      ctx(),
    );
    expect(teamMock).toHaveBeenCalledOnce();
    expect(teamMock.mock.calls[0]![0].input.team).toHaveLength(2);
    expect(r.content).toBe("detached-team");
  });

  it("csv mode expands each row into a templated objective", async () => {
    const specs: SubagentRunSpec[] = [];
    const tool = {
      ...taskTool,
      runner: {
        async run(spec: SubagentRunSpec) {
          specs.push(spec);
          return { conclusion: `did: ${spec.objective}`, steps: 1, ok: true };
        },
      },
      admission: undefined,
    };
    const r = await tool.execute(
      {
        csv: "name,lang\nalpha,ts\nbeta,py",
        csv_template: "migrate {name} written in {lang}",
      } as never,
      ctx(),
    );
    expect(r.isError).toBeFalsy();
    expect(specs.map((s) => s.objective)).toEqual(["migrate alpha written in ts", "migrate beta written in py"]);
    expect(r.content).toContain("migrate alpha written in ts");
  });

  it("csv mode without a template joins the row fields", async () => {
    const specs: SubagentRunSpec[] = [];
    const tool = {
      ...taskTool,
      runner: {
        async run(spec: SubagentRunSpec) {
          specs.push(spec);
          return { conclusion: "ok", steps: 1, ok: true };
        },
      },
      admission: undefined,
    };
    await tool.execute({ csv: "a,b\nx1,y1" } as never, ctx());
    expect(specs.map((s) => s.objective)).toEqual(["x1 y1"]);
  });

  it("deferred task_batch tool executes CSV batches", async () => {
    const specs: SubagentRunSpec[] = [];
    taskBatchTool.runner = {
      async run(spec: SubagentRunSpec) {
        specs.push(spec);
        return { conclusion: `did: ${spec.objective}`, steps: 1, ok: true };
      },
    };
    taskBatchTool.admission = undefined;
    try {
      const r = await taskBatchTool.execute(
        {
          csv: "name,lang\nalpha,ts\nbeta,py",
          csv_template: "migrate {name} in {lang}",
          agent_type: "worker",
          maxSteps: 7,
        },
        ctx(),
      );
      expect(r.isError).toBeFalsy();
      expect(specs.map((s) => s.objective)).toEqual(["migrate alpha in ts", "migrate beta in py"]);
      expect(specs.every((s) => s.agentType === "worker" && s.maxSteps === 7)).toBe(true);
      expect(r.content).toContain("migrate alpha in ts");
    } finally {
      taskBatchTool.runner = undefined;
      taskBatchTool.admission = undefined;
    }
  });
});

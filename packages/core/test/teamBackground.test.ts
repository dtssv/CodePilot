// Backgrounded teams: the orchestration detaches under its own abort wire,
// members register individually (quiet) as they launch so steer / interrupt /
// list / wait work uniformly, and the team entry tracks the merged result.

import { afterEach, describe, expect, it } from "vitest";

import { taskTool, type SubagentRunSpec, type SubagentRunResult } from "@codepilot/subagent/task.js";
import { BackgroundSubagentRegistry } from "@codepilot/subagent/subagentJobs.js";
import type { Event } from "../src/types.js";

interface MemberHandle {
  spec: SubagentRunSpec;
  finish: (r: SubagentRunResult) => void;
  aborted: () => boolean;
}

function controllableRunner() {
  const members = new Map<string, MemberHandle>();
  return {
    members,
    runner: {
      async run(spec: SubagentRunSpec): Promise<SubagentRunResult> {
        let aborted = false;
        spec.signal?.addEventListener("abort", () => { aborted = true; }, { once: true });
        return await new Promise<SubagentRunResult>((resolve) => {
          // Key by the objective's first line: team objectives carry trailing
          // coordination/roster hints, but tests address members by their
          // original one-line objective.
          members.set(spec.objective.split("\n")[0], {
            spec,
            finish: resolve,
            aborted: () => aborted,
          });
        });
      },
    },
  };
}

function ctx() {
  return {
    cwd: "/tmp",
    subagentDepth: 0,
    toolCallId: "call_team_bg",
    emitEvent: (_e: Event) => {},
  } as never;
}

function resetTaskTool(): void {
  taskTool.subagentTimeoutMs = undefined;
  taskTool.runner = undefined;
  taskTool._sem = undefined;
  taskTool._spawned = 0;
  taskTool._runSeq = 0;
  taskTool.backgroundRegistry = undefined;
}

afterEach(resetTaskTool);

const TEAM_INPUT = {
  objective: "build the feature",
  team: [
    { role: "worker", objective: "part alpha" },
    { role: "worker", objective: "part beta" },
  ],
  merge_strategy: "concat",
  run: "background",
} as never;

async function waitFor<T>(fn: () => T | undefined, tries = 100): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const v = fn();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("waitFor timed out");
}

describe("backgrounded teams", () => {
  it("registers quiet member entries and a team entry that resolves with the merged result", async () => {
    const mock = controllableRunner();
    taskTool.runner = mock.runner;
    const registry = new BackgroundSubagentRegistry();
    taskTool.backgroundRegistry = registry;

    const result = await taskTool.execute(TEAM_INPUT, ctx());
    expect(result.isError).toBeFalsy();
    const teamId = result.content.match(/team_[a-f0-9-]+/)?.[0];
    expect(teamId).toBeTruthy();

    // Members register as they launch, quiet, each with its own steer lane.
    await waitFor(() => (registry.list().length >= 3 ? true : undefined));
    const entries = registry.list();
    const teamEntry = entries.find((e) => e.sessionId === teamId)!;
    const memberEntries = entries.filter((e) => e.sessionId !== teamId);
    expect(teamEntry.quiet).toBeFalsy();
    expect(memberEntries).toHaveLength(2);
    for (const m of memberEntries) expect(m.quiet).toBe(true);

    // Members accept individual steers; a steer on the team entry broadcasts
    // into every live member's mailbox (the team has no single transcript).
    const alpha = memberEntries.find((e) => e.objective.startsWith("part alpha"))!;
    expect(registry.steer(alpha.sessionId, "use postgres instead")).toBe(true);
    expect(registry.steer(teamId!, "team-wide correction")).toBe(true);
    await waitFor(() =>
      mock.members.get("part beta")?.spec.mailbox?.items.some((i) => i.text === "team-wide correction")
        ? true
        : undefined,
    );
    for (const objective of ["part alpha", "part beta"]) {
      const lane = mock.members.get(objective)!.spec.mailbox!;
      // alpha got its individual steer AND the broadcast; beta only the broadcast.
      expect(lane.items.some((i) => i.text === "team-wide correction")).toBe(true);
    }
    expect(
      mock.members.get("part alpha")!.spec.mailbox!.items.some((i) => i.text === "use postgres instead"),
    ).toBe(true);
    expect(
      mock.members.get("part beta")!.spec.mailbox!.items.some((i) => i.text === "use postgres instead"),
    ).toBe(false);

    // Finish both members; the team entry settles with the merged text.
    mock.members.get("part alpha")!.finish({ conclusion: "alpha done", steps: 2, ok: true });
    mock.members.get("part beta")!.finish({ conclusion: "beta done", steps: 3, ok: true });
    const settled = await waitFor(() => {
      const t = registry.get(teamId!);
      return t && t.status !== "running" ? t : undefined;
    });
    expect(settled.status).toBe("ok");
    expect(settled.summary).toContain("alpha done");
    expect(settled.summary).toContain("beta done");
    expect(settled.steps).toBe(5);
  }, 15_000);

  it("interrupting one member aborts only that member, not its siblings", async () => {
    const mock = controllableRunner();
    taskTool.runner = mock.runner;
    const registry = new BackgroundSubagentRegistry();
    taskTool.backgroundRegistry = registry;

    await taskTool.execute(TEAM_INPUT, ctx());
    await waitFor(() => (registry.list().length >= 3 ? true : undefined));
    const memberEntries = registry.list().filter((e) => !e.sessionId.startsWith("team_"));
    const alpha = memberEntries.find((e) => e.objective.startsWith("part alpha"))!;
    const beta = memberEntries.find((e) => e.objective.startsWith("part beta"))!;

    expect(registry.interrupt(alpha.sessionId)).toBe(true);
    await waitFor(() => (mock.members.get("part alpha")?.aborted() ? true : undefined));
    expect(mock.members.get("part beta")!.aborted()).toBe(false);

    // The surviving member still finishes; the team merge reflects the loss.
    mock.members.get("part beta")!.finish({ conclusion: "beta survived", steps: 1, ok: true });
    // The interrupted member's run promise never resolves on its own — resolve
    // it the way a real runner would on abort.
    mock.members.get("part alpha")!.finish({ conclusion: "aborted", steps: 0, ok: false });
    const teamId = registry.list().find((e) => e.sessionId.startsWith("team_"))!.sessionId;
    const settled = await waitFor(() => {
      const t = registry.get(teamId);
      return t && t.status !== "running" ? t : undefined;
    });
    expect(settled.summary).toContain("beta survived");
  }, 15_000);

  it("interrupting the team entry aborts every member", async () => {
    const mock = controllableRunner();
    taskTool.runner = mock.runner;
    const registry = new BackgroundSubagentRegistry();
    taskTool.backgroundRegistry = registry;

    const result = await taskTool.execute(TEAM_INPUT, ctx());
    const teamIdMatch = result.content.match(/team_[a-f0-9-]+/);
    expect(teamIdMatch).not.toBeNull();
    const teamId = teamIdMatch![0]!;
    await waitFor(() => (registry.list().length >= 3 ? true : undefined));

    expect(registry.interrupt(teamId)).toBe(true);
    await waitFor(() =>
      mock.members.get("part alpha")?.aborted() && mock.members.get("part beta")?.aborted()
        ? true
        : undefined,
    );
    for (const m of mock.members.values()) m.finish({ conclusion: "aborted", steps: 0, ok: false });
    const settled = await waitFor(() => {
      const t = registry.get(teamId);
      return t && t.status !== "running" ? t : undefined;
    });
    expect(["interrupted", "failed", "ok"]).toContain(settled.status);
  }, 15_000);
});

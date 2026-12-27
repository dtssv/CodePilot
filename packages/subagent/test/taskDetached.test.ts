import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchDetachedSubagent, dispatchDetachedTeam, type DetachedContext } from "../src/taskDetached.js";
import { spawnDetachedSubagent } from "@codepilot/subagent/detachedSpawn.js";
import { BackgroundSubagentRegistry } from "@codepilot/subagent/subagentJobs.js";

vi.mock("@codepilot/subagent/detachedSpawn.js", () => ({
  spawnDetachedSubagent: vi.fn(),
}));

const spawnMock = vi.mocked(spawnDetachedSubagent);

function makeSpawned(result: { conclusion: string; steps: number; ok: boolean }) {
  return {
    steer: vi.fn(async () => undefined),
    kill: vi.fn(),
    done: Promise.resolve(result),
    pid: 424242,
    specPath: "/tmp/spec.json",
    resultPath: "/tmp/result.json",
    mailboxPath: "/tmp/mailbox.jsonl",
  };
}

function makeDc(overrides: Partial<DetachedContext> = {}): DetachedContext {
  return {
    stateDir: mkdtempSync(join(tmpdir(), "cp-det-state-")),
    permissionMode: () => "auto",
    permissionRules: ["bash(git *)"],
    sandboxSnapshot: { mode: "workspace-write" },
    deliveryRoots: () => ["/tmp/delivery"],
    enabled: true,
    ...overrides,
  };
}

function baseArgs(dc: DetachedContext, result = { conclusion: "done", steps: 2, ok: true }) {
  const spawned = makeSpawned(result);
  spawnMock.mockResolvedValue(spawned as never);
  const registry = new BackgroundSubagentRegistry();
  const progressEvents: unknown[] = [];
  const controller = new AbortController();
  const mailbox = { items: [] as Array<{ source: string; text: string }> };
  const sem = {
    withPermit: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
  };
  return {
    spawned,
    registry,
    controller,
    mailbox,
    progressEvents,
    args: {
      dc,
      ctx: { cwd: "/tmp/project", sessionId: "parent-1" },
      input: { objective: "explore the repo", agent_type: "explore" as const },
      ownerId: "sub_test1",
      runSeq: 1,
      currentDepth: 0,
      controller,
      mailbox: mailbox as never,
      progress: (extra: unknown) => {
        progressEvents.push(extra);
      },
      sem: sem as never,
      registry,
    },
  };
}

describe("dispatchDetachedSubagent", () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it("builds the spec from live permission/delivery state and registers the job", async () => {
    const dc = makeDc({
      endpoint: () => ({ provider: "anthropic", model: "claude-x" }) as never,
      permissionRuleBuckets: () => ({ allow: ["a"], ask: [], deny: ["d"] }),
      projectStateDir: mkdtempSync(join(tmpdir(), "cp-det-ps-")),
    });
    const { args, registry } = baseArgs(dc);
    const out = await dispatchDetachedSubagent(args);

    expect(spawnMock).toHaveBeenCalledOnce();
    const spec = spawnMock.mock.calls[0]![0].spec;
    expect(spec).toMatchObject({
      cwd: "/tmp/project",
      objective: "explore the repo",
      agentType: "explore",
      depth: 1,
      isolation: "none",
      context: "fresh",
      parentSessionId: "parent-1",
      ownerId: "sub_test1",
    });
    expect(spec.permissions).toMatchObject({
      mode: "auto",
      rules: ["bash(git *)"],
    });
    expect(spec.permissions.ruleBuckets).toEqual({
      allow: ["a"],
      ask: [],
      deny: ["d"],
    });
    expect(spec.deliveryRoots).toEqual(["/tmp/delivery"]);
    expect(spec.endpoint).toMatchObject({ provider: "anthropic" });
    expect(out.content).toContain("session_id: sub_test1");
    expect(registry.get("sub_test1")).toBeTruthy();

    await new Promise((r) => setTimeout(r, 20));
    expect(registry.get("sub_test1")?.status).toBe("ok");
  });

  it("completed usage rolls up to the parent stream and retro-feeds the tree pool", async () => {
    const track = vi.fn();
    const ledger = {
      track,
      usd: 0,
      budgetUsd: 10,
      exceeded: false,
    };
    const dc = makeDc({ treeCostLedger: ledger as never });
    const result = {
      conclusion: "done",
      steps: 2,
      ok: true,
      usage: { input: 1000, output: 500, costUSD: 0.42 },
    };
    const { args } = baseArgs(dc, result);
    const emitted: Array<{
      type: string;
      usage?: unknown;
      rollup?: boolean;
      attribution?: unknown;
    }> = [];
    args.ctx = {
      ...args.ctx,
      emitEvent: (e: never) => {
        emitted.push(e);
      },
      toolCallId: "tc_1",
    };
    args.input = { ...args.input, model: "claude-sonnet-4.5" };
    await dispatchDetachedSubagent(args);
    // The completion rollup is emitted in the done continuation — let it settle.
    await new Promise((r) => setTimeout(r, 30));

    const rollup = emitted.find((e) => e.type === "usage");
    expect(rollup).toBeDefined();
    expect(rollup!.rollup).toBe(true);
    expect(rollup!.usage).toMatchObject({ input: 1000, output: 500 });
    expect(rollup!.attribution).toMatchObject({
      kind: "subagent",
      parentToolCallId: "tc_1",
      subagentSessionId: "sub_test1",
    });
    expect(track).toHaveBeenCalledWith(0.42);
  });

  it("estimates the retro-feed amount when the child reports no costUSD", async () => {
    const track = vi.fn();
    const ledger = { track, usd: 0, budgetUsd: 10, exceeded: false };
    const dc = makeDc({ treeCostLedger: ledger as never });
    const result = {
      conclusion: "done",
      steps: 2,
      ok: true,
      usage: { input: 100_000, output: 50_000 },
    };
    const { args } = baseArgs(dc, result);
    args.ctx = { ...args.ctx, emitEvent: () => undefined, toolCallId: "tc_1" };
    args.input = { ...args.input, model: "claude-sonnet-4.5" };
    await dispatchDetachedSubagent(args);
    await new Promise((r) => setTimeout(r, 30));

    expect(track).toHaveBeenCalledOnce();
    const fed = track.mock.calls[0]![0] as number;
    expect(fed).toBeGreaterThan(0.5);
  });

  it("bridges mailbox pushes to the child steer file transport", async () => {
    const dc = makeDc();
    const { args, spawned, mailbox } = baseArgs(dc);
    await dispatchDetachedSubagent(args);
    mailbox.items.push({ source: "user", text: "course correct" } as never);
    expect(spawned.steer).toHaveBeenCalledWith("course correct");
    expect(mailbox.items).toHaveLength(1);
  });

  it("bridges controller abort onto the child process group kill", async () => {
    const dc = makeDc();
    const { args, spawned, controller } = baseArgs(dc);
    await dispatchDetachedSubagent(args);
    controller.abort();
    expect(spawned.kill).toHaveBeenCalled();
    expect(controller.signal.aborted).toBe(true);
  });

  it("forwards the recorded transcript before the terminal state", async () => {
    const ps = mkdtempSync(join(tmpdir(), "cp-det-ps-"));
    mkdirSync(join(ps, "subagents"), { recursive: true });
    writeFileSync(join(ps, "subagents", "sub_test1.jsonl"), `${JSON.stringify({ type: "message", role: "assistant", content: [] })}\n`);
    const dc = makeDc({ projectStateDir: ps });
    const { args, progressEvents } = baseArgs(dc);
    await dispatchDetachedSubagent(args);
    await new Promise((r) => setTimeout(r, 30));
    const kinds = progressEvents.map((e) => (e as { state?: string; event?: unknown }).state ?? "event");
    expect(kinds[0]).toBe("event");
    expect(kinds).toContain("ok");
  });

  it("survives a missing transcript file and a rejecting done promise", async () => {
    const dc = makeDc({ projectStateDir: "/nonexistent-ps-dir" });
    const failing = makeSpawned({ conclusion: "", steps: 0, ok: false });
    failing.done = Promise.reject(new Error("child crashed"));
    spawnMock.mockReset();
    spawnMock.mockResolvedValue(failing as never);
    const registry = new BackgroundSubagentRegistry();
    const progressEvents: unknown[] = [];
    const controller = new AbortController();
    const sem = {
      withPermit: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
    };
    await dispatchDetachedSubagent({
      dc,
      ctx: { cwd: "/tmp/project" },
      input: { objective: "obj" },
      ownerId: "sub_fail",
      runSeq: 2,
      currentDepth: 0,
      controller,
      mailbox: { items: [] } as never,
      progress: (extra: unknown) => {
        progressEvents.push(extra);
      },
      sem: sem as never,
      registry,
    });
    await new Promise((r) => setTimeout(r, 30));
    const states = progressEvents.map((e) => (e as { state?: string }).state);
    expect(states).toContain("failed");
    const meta = registry.get("sub_fail");
    expect(meta?.status).toBe("failed");
  });
});

describe("dispatchDetachedTeam", () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it("dispatches the whole team as one child process with team spec", async () => {
    const dc = makeDc();
    const spawned = makeSpawned({ conclusion: "merged", steps: 5, ok: true });
    spawnMock.mockResolvedValue(spawned as never);
    const registry = new BackgroundSubagentRegistry();
    const controller = new AbortController();
    const sem = {
      withPermit: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
    };
    const out = await dispatchDetachedTeam({
      dc,
      ctx: { cwd: "/tmp/project", sessionId: "parent-9" },
      input: {
        objective: "team objective",
        team: [
          { role: "leader", objective: "lead" },
          { role: "worker", objective: "work" },
        ],
        merge_strategy: "leader_summary",
        shared_worktree: true,
        team_isolation: "shared",
        team_board: true,
      },
      teamId: "team_1",
      runSeq: 3,
      currentDepth: 0,
      controller,
      sem: sem as never,
      registry,
    });
    const spec = spawnMock.mock.calls[0]![0].spec;
    expect(spec.team).toMatchObject({
      merge_strategy: "leader_summary",
      shared_worktree: true,
      isolation: "shared",
      team_board: true,
    });
    expect(spec.team?.members).toHaveLength(2);
    expect(spec.ownerId).toBe("team_1");
    expect(out.content).toContain("team_1");
    expect(registry.get("team_1")).toBeTruthy();

    const meta = registry.get("team_1");
    void meta;
    controller.abort();
    expect(spawned.kill).toHaveBeenCalled();
  });

  it("refuses a detached spawn before any process work when the tree pool is exhausted", async () => {
    const dc = makeDc({
      treeCostLedger: {
        track: vi.fn(),
        usd: 5,
        budgetUsd: 5,
        exceeded: true,
      } as never,
    });
    const { args } = baseArgs(dc);
    const out = await dispatchDetachedSubagent(args);
    expect(out.content).toContain("exhausted");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("refuses a detached team spawn when the tree pool is exhausted", async () => {
    const dc = makeDc({
      treeCostLedger: {
        track: vi.fn(),
        usd: 6,
        budgetUsd: 5,
        exceeded: true,
      } as never,
    });
    spawnMock.mockResolvedValue(makeSpawned({ conclusion: "x", steps: 1, ok: true }) as never);
    const out = await dispatchDetachedTeam({
      dc,
      ctx: { cwd: "/tmp/project" },
      input: { objective: "obj", team: [{ role: "leader" }] },
      teamId: "team_refused",
      runSeq: 1,
      currentDepth: 0,
      controller: new AbortController(),
      sem: {
        withPermit: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
      } as never,
      registry: new BackgroundSubagentRegistry(),
    });
    expect(out.content).toContain("exhausted");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("team completion usage rolls up and retro-feeds the tree pool", async () => {
    const track = vi.fn();
    const dc = makeDc({
      treeCostLedger: {
        track,
        usd: 0,
        budgetUsd: 10,
        exceeded: false,
      } as never,
    });
    const spawned = makeSpawned({
      conclusion: "merged",
      steps: 5,
      ok: true,
      usage: { input: 4000, output: 2000, costUSD: 1.7 },
    } as never);
    spawnMock.mockResolvedValue(spawned as never);
    const registry = new BackgroundSubagentRegistry();
    const controller = new AbortController();
    const sem = {
      withPermit: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
    };
    const emitted: Array<{
      type: string;
      attribution?: unknown;
      usage?: unknown;
    }> = [];
    await dispatchDetachedTeam({
      dc,
      ctx: {
        cwd: "/tmp/project",
        emitEvent: (e: never) => {
          emitted.push(e);
        },
        toolCallId: "tc_team",
      },
      input: { objective: "obj", team: [{ role: "leader" }] },
      teamId: "team_pool",
      runSeq: 1,
      currentDepth: 0,
      controller,
      sem: sem as never,
      registry,
    });
    await new Promise((r) => setTimeout(r, 30));

    const rollup = emitted.find((e) => e.type === "usage");
    expect(rollup).toBeDefined();
    expect(rollup!.attribution).toMatchObject({
      kind: "subagent",
      subagentSessionId: "team_pool",
    });
    expect(track).toHaveBeenCalledWith(1.7);
  });

  it("team steer pushes forward to the child mailbox transport", async () => {
    const dc = makeDc();
    const spawned = makeSpawned({ conclusion: "merged", steps: 1, ok: true });
    spawnMock.mockResolvedValue(spawned as never);
    const registry = new BackgroundSubagentRegistry();
    const controller = new AbortController();
    const sem = {
      withPermit: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
    };
    await dispatchDetachedTeam({
      dc,
      ctx: { cwd: "/tmp/project" },
      input: { objective: "obj", team: [{ role: "leader" }] },
      teamId: "team_2",
      runSeq: 4,
      currentDepth: 0,
      controller,
      sem: sem as never,
      registry,
    });
    expect(registry.steer("team_2", "redirect")).toBe(true);
    expect(spawned.steer).toHaveBeenCalledWith("redirect");
  });
});

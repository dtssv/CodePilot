// Automation observability: output capture persistence, shell-command task
// validation, and list-surface rendering of what runs actually did.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { addScheduledTask, listScheduledTasks, schedulerTick } from "@codepilot/workspace/scheduledTasks.js";
import { scheduleTool } from "../src/schedule.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

const STORE = join(homedir(), ".codepilot", "scheduled-tasks.json");
beforeEach(() => rmSync(STORE, { force: true }));
afterEach(() => rmSync(STORE, { force: true }));

function ctx(): ToolContext {
  return {
    cwd: "/tmp",
    artifact: async () => "a",
    readArtifact: async () => "",
  } as ToolContext;
}

describe("output capture", () => {
  it("the run's output lands on the task record after a tick", async () => {
    const task = await addScheduledTask({
      title: "nightly",
      prompt: "do the thing",
      cwd: "/tmp",
      kind: "once",
      runAt: Date.now() - 1000,
    });
    await schedulerTick({
      isIdle: true,
      idleForMs: 99999,
      run: async () => ({ ok: true, output: "all done, 3 files changed" }),
    });
    const [stored] = await listScheduledTasks();
    expect(stored!.id).toBe(task.id);
    expect(stored!.lastStatus).toBe("ok");
    expect(stored!.lastOutput).toBe("all done, 3 files changed");
  });

  it("oversized output is bounded to a tail excerpt", async () => {
    await addScheduledTask({
      title: "chatty",
      prompt: "x",
      cwd: "/tmp",
      kind: "once",
      runAt: Date.now() - 1000,
    });
    const huge = "y".repeat(5000);
    await schedulerTick({
      isIdle: true,
      idleForMs: 99999,
      run: async () => ({ ok: true, output: huge }),
    });
    const [stored] = await listScheduledTasks();
    expect(stored!.lastOutput!.length).toBe(2000);
    expect(stored!.lastOutput).toBe(huge.slice(-2000));
  });

  it("a failing run records the error alongside any partial output", async () => {
    await addScheduledTask({
      title: "flaky",
      prompt: "x",
      cwd: "/tmp",
      kind: "once",
      runAt: Date.now() - 1000,
    });
    await schedulerTick({
      isIdle: true,
      idleForMs: 99999,
      run: async () => ({
        ok: false,
        error: "exited with code 1",
        output: "partial log tail",
      }),
    });
    const [stored] = await listScheduledTasks();
    expect(stored!.lastStatus).toBe("error");
    expect(stored!.lastError).toBe("exited with code 1");
    expect(stored!.lastOutput).toBe("partial log tail");
  });
});

describe("shell command tasks", () => {
  it("create accepts shell_command in place of prompt", async () => {
    const r = await scheduleTool.execute(
      {
        action: "create",
        title: "tests",
        shell_command: "npm test",
        at: "in 5 minutes",
      },
      ctx(),
    );
    expect(r.isError).toBeFalsy();
    const [stored] = await listScheduledTasks();
    expect(stored!.shellCommand).toBe("npm test");
    expect(stored!.prompt).toBe("");
  });

  it("create requires at least one of prompt / shell_command", async () => {
    const r = await scheduleTool.execute({ action: "create", title: "empty", at: "in 5 minutes" }, ctx());
    expect(r.isError).toBe(true);
    expect(r.content).toContain("prompt or shell_command");
  });

  it("shell tasks reject session delivery as meaningless", async () => {
    const r = await scheduleTool.execute(
      {
        action: "create",
        title: "x",
        shell_command: "ls",
        at: "in 5 minutes",
        delivery: "this_session",
      },
      ctx(),
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain("deliver nowhere");
  });

  it("the list surface marks shell tasks and excerpts their output", async () => {
    await addScheduledTask({
      title: "shelly",
      prompt: "",
      shellCommand: "make build",
      cwd: "/tmp",
      kind: "once",
      runAt: Date.now() - 1000,
    });
    await schedulerTick({
      isIdle: true,
      idleForMs: 99999,
      run: async () => ({ ok: true, output: "build finished in 42s" }),
    });
    const r = await scheduleTool.execute({ action: "list" }, ctx());
    expect(r.content).toContain("(shell)");
    expect(r.content).toContain("output: build finished in 42s");
  });

  it("long output renders truncated with an ellipsis marker", async () => {
    await addScheduledTask({
      title: "loud",
      prompt: "",
      shellCommand: "x",
      cwd: "/tmp",
      kind: "once",
      runAt: Date.now() - 1000,
    });
    await schedulerTick({
      isIdle: true,
      idleForMs: 99999,
      run: async () => ({ ok: true, output: "z".repeat(400) }),
    });
    const r = await scheduleTool.execute({ action: "list" }, ctx());
    expect(r.content).toContain("…");
    expect(r.content).not.toContain("z".repeat(200));
  });
});

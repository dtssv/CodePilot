import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { addScheduledTask, listScheduledTasks, removeScheduledTask, updateScheduledTask } from "@codepilot/workspace/scheduledTasks.js";
import { runScheduledShellCommand } from "@codepilot/workspace/scheduledShell.js";
import { evaluatePermissionPolicyDetailed } from "@codepilot/permissions/policyDecision.js";
import { scheduleTool as realScheduleTool } from "../src/schedule.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const t of await listScheduledTasks()) await removeScheduledTask(t.id);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "cp-sched-shell-"));
  dirs.push(d);
  return d;
}

describe.skipIf(process.platform === "win32")("scheduled shell execution trust", () => {
  it("runs an approved shell task and withholds secret environment variables", async () => {
    process.env.SCHEDULER_SHELL_SECRET_TEST = "secret-value";
    const cwd = tmp();
    const task = await addScheduledTask({
      title: "env probe",
      prompt: "",
      cwd,
      kind: "once",
      runAt: Date.now(),
      shellCommand: "env",
    });
    const r = await runScheduledShellCommand(task);
    expect(r.ok).toBe(true);
    expect(r.output).toContain("PATH=");
    expect(r.output).not.toContain("SCHEDULER_SHELL_SECRET_TEST");
    expect(r.output).not.toContain("secret-value");
    expect(r.sandboxBackend).toBeDefined();
  }, 20_000);

  it("non-zero exit surfaces the exit code error arm", async () => {
    const cwd = tmp();
    const task = await addScheduledTask({
      title: "fail probe",
      prompt: "",
      cwd,
      kind: "once",
      runAt: Date.now(),
      shellCommand: "echo out-text; exit 3",
    });
    const r = await runScheduledShellCommand(task);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("exited with code 3");
    expect(r.output).toContain("out-text");
  }, 20_000);

  it("silent success carries no output field", async () => {
    const cwd = tmp();
    const task = await addScheduledTask({
      title: "silent probe",
      prompt: "",
      cwd,
      kind: "once",
      runAt: Date.now(),
      shellCommand: "true",
    });
    const r = await runScheduledShellCommand(task);
    expect(r.ok).toBe(true);
    expect(r.output).toBeUndefined();
  }, 20_000);

  it("timeout kills the process tree and surfaces a non-zero exit", async () => {
    const cwd = tmp();
    const task = await addScheduledTask({
      title: "slow probe",
      prompt: "",
      cwd,
      kind: "once",
      runAt: Date.now(),
      shellCommand: "sleep 30",
    });
    const started = Date.now();
    const r = await runScheduledShellCommand(task, { timeoutMs: 400 });
    expect(r.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);

  it("a deleted cwd surfaces the spawn error instead of hanging", async () => {
    const cwd = tmp();
    const task = await addScheduledTask({
      title: "gone cwd",
      prompt: "",
      cwd,
      kind: "once",
      runAt: Date.now(),
      shellCommand: "echo hi",
    });
    rmSync(cwd, { recursive: true, force: true });
    const r = await runScheduledShellCommand(task);
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
  }, 20_000);

  it("a task without shellCommand refuses before any spawn", async () => {
    const cwd = tmp();
    const task = await addScheduledTask({
      title: "prompt only",
      prompt: "do it",
      cwd,
      kind: "once",
      runAt: Date.now(),
    });
    const r = await runScheduledShellCommand(task);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("no shellCommand");
  });

  it("refuses a persisted definition whose command changed after approval", async () => {
    const cwd = tmp();
    const task = await addScheduledTask({
      title: "tamper probe",
      prompt: "",
      cwd,
      kind: "once",
      runAt: Date.now(),
      shellCommand: "printf approved",
    });
    const tampered = { ...task, shellCommand: "printf tampered" };
    const r = await runScheduledShellCommand(tampered);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not approved|changed/);
  });

  it("refuses a definition whose cwd changed after approval", async () => {
    const cwd = tmp();
    const task = await addScheduledTask({
      title: "cwd probe",
      prompt: "",
      cwd,
      kind: "once",
      runAt: Date.now(),
      shellCommand: "printf approved",
    });
    const r = await runScheduledShellCommand({ ...task, cwd: tmp() });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not approved|changed/);
  });

  it("a permissioned edit re-approves the new exact definition", async () => {
    const cwd = tmp();
    const task = await addScheduledTask({
      title: "edit probe",
      prompt: "",
      cwd,
      kind: "once",
      runAt: Date.now(),
      shellCommand: "printf before",
    });
    const edited = await updateScheduledTask(task.id, {
      shellCommand: "printf after",
    });
    expect(edited).not.toBeNull();
    const r = await runScheduledShellCommand(edited!);
    expect(r.ok).toBe(true);
    expect(r.output).toBe("after");
  }, 20_000);
});

describe("scheduled shell creation permission", () => {
  const scheduleTool = realScheduleTool;
  const input = {
    action: "create",
    title: "nightly",
    kind: "once",
    at: "23:00",
    shell_command: "npm test",
  };

  it("asks even in auto-edit mode and classifies the ask as a hard floor", () => {
    const r = evaluatePermissionPolicyDetailed({
      tool: scheduleTool,
      input,
      cwd: "/repo",
      mode: "auto-edit",
    });
    expect(r.decision).toBe("ask");
    expect(r.severity).toBe("hard");
    expect(r.provenance).toMatchObject({
      kind: "tool-policy",
      detail: "scheduled-shell-command",
    });
  });

  it("still asks in yolo mode because approval binds the future executable definition", () => {
    const r = evaluatePermissionPolicyDetailed({
      tool: scheduleTool,
      input,
      cwd: "/repo",
      mode: "yolo",
    });
    expect(r.decision).toBe("ask");
  });

  it("prompt-only schedule creation keeps the ordinary write-tier policy", () => {
    const r = evaluatePermissionPolicyDetailed({
      tool: scheduleTool,
      input: { ...input, shell_command: undefined, prompt: "check status" },
      cwd: "/repo",
      mode: "auto-edit",
    });
    expect(r.decision).toBe("allow");
  });
});

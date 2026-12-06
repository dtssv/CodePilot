import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  addScheduledTask,
  listScheduledTasks,
  removeScheduledTask,
  updateScheduledTask,
} from "../src/agent/scheduledTasks.js";
import { runScheduledShellCommand } from "../src/agent/scheduledShell.js";
import { evaluatePermissionPolicyDetailed } from "../src/permissions/policyDecision.js";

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
    const edited = await updateScheduledTask(task.id, { shellCommand: "printf after" });
    expect(edited).not.toBeNull();
    const r = await runScheduledShellCommand(edited!);
    expect(r.ok).toBe(true);
    expect(r.output).toBe("after");
  }, 20_000);
});

describe("scheduled shell creation permission", () => {
  const scheduleTool = { name: "schedule", permission: "write" as const };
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
    expect(r.provenance).toMatchObject({ kind: "tool-policy", detail: "scheduled-shell-command" });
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

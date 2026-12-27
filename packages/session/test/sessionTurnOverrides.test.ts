import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSession } from "@codepilot/session/session.js";

const tempHome = process.env.HOME ?? tmpdir();

describe("Session — turn-scoped overrides (slash commands)", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "turn-"));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("getModel returns the session model by default", async () => {
    const s = await createSession({ cwd: workDir, model: "claude-sonnet-4-5" });
    expect(s.models.getModel()).toBe("claude-sonnet-4-5");
    await s.lifecycle.dispose();
  });

  it("setModel persistently changes the model", async () => {
    const s = await createSession({ cwd: workDir, model: "model-a" });
    expect(s.models.getModel()).toBe("model-a");
    await s.models.setModel("model-b");
    expect(s.models.getModel()).toBe("model-b");
    // Stays after the change (not turn-scoped).
    expect(s.models.getModel()).toBe("model-b");
    await s.lifecycle.dispose();
  });

  it("setModel ignores empty or identical values", async () => {
    const s = await createSession({ cwd: workDir, model: "model-a" });
    await s.models.setModel("model-a");
    expect(s.models.getModel()).toBe("model-a");
    await s.models.setModel("");
    expect(s.models.getModel()).toBe("model-a");
    await s.lifecycle.dispose();
  });

  it("setTurnOverrides sets a turn-scoped model override", async () => {
    const s = await createSession({ cwd: workDir, model: "session-model" });
    s.meta.setTurnOverrides({ model: "override-model" });
    expect(s.models.getModel()).toBe("override-model");
    expect(s.meta.getTurnOverrides().model).toBe("override-model");
    await s.lifecycle.dispose();
  });

  it("setTurnOverrides with model 'inherit' keeps the session model", async () => {
    const s = await createSession({ cwd: workDir, model: "session-model" });
    s.meta.setTurnOverrides({ model: "inherit" });
    expect(s.models.getModel()).toBe("session-model");
    expect(s.meta.getTurnOverrides().model).toBeNull();
    await s.lifecycle.dispose();
  });

  it("clearTurnOverrides restores the session model", async () => {
    const s = await createSession({ cwd: workDir, model: "session-model" });
    s.meta.setTurnOverrides({ model: "override-model" });
    expect(s.models.getModel()).toBe("override-model");
    s.meta.clearTurnOverrides();
    expect(s.models.getModel()).toBe("session-model");
    expect(s.meta.getTurnOverrides().model).toBeNull();
    await s.lifecycle.dispose();
  });

  it("setTurnOverrides adds allowed-tools as session permission rules", async () => {
    const s = await createSession({ cwd: workDir, model: "m" });
    const before = s.permissions.getPermissionRules().allow.length;
    s.meta.setTurnOverrides({ allowedTools: ["bash", "read_file"] });
    const after = s.permissions.getPermissionRules().allow.length;
    expect(after).toBe(before + 2);
    expect(s.permissions.getPermissionRules().allow).toContain("bash");
    expect(s.permissions.getPermissionRules().allow).toContain("read_file");
    await s.lifecycle.dispose();
  });

  it("clearTurnOverrides removes only the rules it pushed (LIFO)", async () => {
    const s = await createSession({ cwd: workDir, model: "m" });
    const baseline = s.permissions.getPermissionRules().allow.length;
    // Simulate an "always" decision (persistent session rule).
    s.permissionEngine.addSessionRule("grep", "allow");
    expect(s.permissions.getPermissionRules().allow.length).toBe(baseline + 1);
    // Now push turn overrides on top.
    s.meta.setTurnOverrides({ allowedTools: ["bash", "read_file"] });
    expect(s.permissions.getPermissionRules().allow.length).toBe(baseline + 3);
    // Clear should pop exactly the 2 turn rules, leaving the "always" grep rule.
    s.meta.clearTurnOverrides();
    expect(s.permissions.getPermissionRules().allow.length).toBe(baseline + 1);
    expect(s.permissions.getPermissionRules().allow).toContain("grep");
    expect(s.permissions.getPermissionRules().allow).not.toContain("bash");
    await s.lifecycle.dispose();
  });

  it("setTurnOverrides clears stale overrides before pushing new ones", async () => {
    const s = await createSession({ cwd: workDir, model: "m" });
    const baseline = s.permissions.getPermissionRules().allow.length;
    s.meta.setTurnOverrides({ allowedTools: ["bash", "read_file", "grep"] });
    expect(s.permissions.getPermissionRules().allow.length).toBe(baseline + 3);
    // Second call should replace, not accumulate.
    s.meta.setTurnOverrides({ allowedTools: ["web_fetch"] });
    expect(s.permissions.getPermissionRules().allow.length).toBe(baseline + 1);
    expect(s.permissions.getPermissionRules().allow).toContain("web_fetch");
    expect(s.permissions.getPermissionRules().allow).not.toContain("bash");
    await s.lifecycle.dispose();
  });

  it("getTurnOverrides returns nulls when nothing is set", async () => {
    const s = await createSession({ cwd: workDir, model: "m" });
    expect(s.meta.getTurnOverrides()).toEqual({
      model: null,
      allowedTools: null,
    });
    await s.lifecycle.dispose();
  });

  it("setTurnOverrides throws after dispose", async () => {
    const s = await createSession({ cwd: workDir, model: "m" });
    await s.lifecycle.dispose();
    expect(() => s.meta.setTurnOverrides({ model: "x" })).toThrow(/disposed/);
  });

  it("setModel throws after dispose", async () => {
    const s = await createSession({ cwd: workDir, model: "m" });
    await s.lifecycle.dispose();
    await expect(s.models.setModel("x")).rejects.toThrow(/disposed/);
  });
});

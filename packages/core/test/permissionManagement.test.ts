// Session-level operational surface for persistent authorization:
// - high-risk-model allow stripping driven by config,
// - saved-rule CRUD that hot-applies to the live engine,
// - pending-batch unlock (an always grant resolves other in-flight prompts the
//   new rule now covers).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSession } from "../src/session/session.js";

const tempHome = process.env.HOME ?? tmpdir();

describe("Session — high-risk model allow-stripping", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "perm-mgmt-"));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("ignores persisted allows for a high-risk model and restores on switch away", async () => {
    const s = await createSession({
      cwd: workDir,
      model: "risky-model-x",
      config: {
        model: "risky-model-x",
        permissions: { allow: ["bash(npm test *)"] },
        highRiskModels: ["risky-model"],
      },
    });
    // The configured allow is still shown (display is the full set)…
    expect(s.permissions.getPermissionRules().allow).toContain("bash(npm test *)");
    // …but the gate is active because the model matches the high-risk list.
    expect(s.permissions.isIgnoringPersistedAllows()).toBe(true);

    // Switching to a non-high-risk model relaxes the gate.
    await s.models.setModel("safe-model-y");
    expect(s.permissions.isIgnoringPersistedAllows()).toBe(false);
    await s.lifecycle.dispose();
  });

  it("leaves the gate off when no high-risk model matches", async () => {
    const s = await createSession({
      cwd: workDir,
      model: "safe-model",
      config: { model: "safe-model", highRiskModels: ["risky-model"] },
    });
    expect(s.permissions.isIgnoringPersistedAllows()).toBe(false);
    await s.lifecycle.dispose();
  });
});

describe("Session — saved permission rule CRUD", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "perm-crud-"));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("lists / adds / removes persisted rules and writes the repo config", async () => {
    const s = await createSession({ cwd: workDir, model: "m" });
    expect(await s.permissions.listSavedPermissionRules("repo")).toEqual({
      allow: [],
      ask: [],
      deny: [],
    });

    const path = await s.permissions.addSavedPermissionRule("bash(npm run build *)", "allow", "repo");
    expect(existsSync(path)).toBe(true);
    const onDisk = JSON.parse(readFileSync(path, "utf-8"));
    expect(onDisk.permissions.allow).toContain("bash(npm run build *)");

    // Hot-applied to the live engine: the rule is now active this session.
    const after = await s.permissions.listSavedPermissionRules("repo");
    expect(after.allow).toContain("bash(npm run build *)");

    expect(await s.permissions.removeSavedPermissionRule("bash(npm run build *)", "allow", "repo")).toBe(true);
    expect(await s.permissions.removeSavedPermissionRule("bash(npm run build *)", "allow", "repo")).toBe(false);
    expect((await s.permissions.listSavedPermissionRules("repo")).allow).not.toContain(
      "bash(npm run build *)",
    );
    await s.lifecycle.dispose();
  });
});

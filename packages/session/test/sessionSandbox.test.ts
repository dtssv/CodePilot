// Session.setSandboxMode: hot-apply a sandbox-mode change to a live session.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSession } from "@codepilot/session/session.js";
import { isolatedWorkerSandboxAvailable } from "./isolatedSandbox.js";

const tempHome = process.env.HOME ?? tmpdir();

describe("Session — setSandboxMode (live sandbox switch)", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "sbx-"));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("defaults to workspace-write and reports status", async () => {
    const s = await createSession({ cwd: workDir });
    expect(s.sandbox.getSandbox().mode).toBe("workspace-write");
    expect(s.sandbox.getSandboxStatus().mode).toBe("workspace-write");
    await s.lifecycle.dispose();
  });

  it("hot-applies mode:off to the live session", async () => {
    const s = await createSession({ cwd: workDir });
    const status = s.sandbox.setSandboxMode("off");
    expect(status.mode).toBe("off");
    // Policy actually re-resolved — not just the status string.
    expect(s.sandbox.getSandbox().mode).toBe("off");
    // With the sandbox off there is no "unavailable" condition regardless of
    // whether a backend exists on this host.
    expect(status.unavailable).toBe(false);
    await s.lifecycle.dispose();
  });

  it("reports the normalized network posture on the status", async () => {
    const s = await createSession({
      cwd: workDir,
      config: {
        sandbox: {
          mode: "workspace-write",
          network: { mode: "proxy", allow: ["example.com"] },
        },
      },
    });
    const status = s.sandbox.getSandboxStatus();
    expect(status.network).toMatchObject({ mode: "proxy", allowCount: 1 });
    expect(status.network.defaulted).toBeUndefined();
    await s.lifecycle.dispose();
  });

  it.skipIf(!isolatedWorkerSandboxAvailable)("marks a cooperative proxy as partial enforcement", async () => {
    const s = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write", network: "proxy" } },
    });
    const policy = s.sandbox.getSandbox();
    policy.proxyUrl = "http://127.0.0.1:9999";
    policy.proxyEnforcement = "best-effort";
    const status = s.sandbox.getSandboxStatus();
    expect(status.network).toMatchObject({
      mode: "proxy",
      enforcement: "best-effort",
    });
    expect(status.enforcement).toBe("partial");
    expect(status.missing).toContain("network-proxy-os-enforcement");
    await s.lifecycle.dispose();
  });

  it.skipIf(!isolatedWorkerSandboxAvailable)("marks an unenforceable proxy as missing OS network enforcement", async () => {
    const s = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write", network: "proxy" } },
    });
    const policy = s.sandbox.getSandbox();
    policy.proxyUrl = "http://127.0.0.1:9999";
    policy.proxyEnforcement = "unavailable";
    const status = s.sandbox.getSandboxStatus();
    expect(status.network.enforcement).toBe("unavailable");
    expect(status.enforcement).toBe("partial");
    expect(status.missing).toContain("network-proxy-os-enforcement");
    await s.lifecycle.dispose();
  });

  it("keeps the running proxy binding across a live mode switch", async () => {
    const s = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write", network: "proxy" } },
    });
    const policy = s.sandbox.getSandbox();
    policy.proxyUrl = "http://127.0.0.1:9999";
    policy.proxyEnforcement = "best-effort";
    s.sandbox.setSandboxMode("read-only");
    expect(s.sandbox.getSandbox().proxyUrl).toBe("http://127.0.0.1:9999");
    expect(s.sandbox.getSandbox().proxyEnforcement).toBe("best-effort");
    expect(s.sandbox.getSandboxStatus().network.enforcement).toBe("best-effort");
    await s.lifecycle.dispose();
  });

  it("mirrors the structured unavailable reason on the status", async () => {
    const s = await createSession({ cwd: workDir });
    const status = s.sandbox.getSandboxStatus();
    // On a host with a real backend, nothing is unavailable and no reason is
    // attached; on a backend-less host (fail-closed), the structured reason
    // carries the platform and an actionable hint.
    if (status.unavailable) {
      expect(status.reason).toBeDefined();
      expect(status.reason!.platform).toBe(process.platform);
      expect(status.reason!.hint).toBeTruthy();
    } else {
      expect(status.reason).toBeUndefined();
    }
    await s.lifecycle.dispose();
  });

  it("switches off → read-only → workspace-write and the policy follows", async () => {
    const s = await createSession({ cwd: workDir });
    s.sandbox.setSandboxMode("off");
    expect(s.sandbox.getSandbox().mode).toBe("off");
    s.sandbox.setSandboxMode("read-only");
    expect(s.sandbox.getSandbox().mode).toBe("read-only");
    s.sandbox.setSandboxMode("workspace-write");
    expect(s.sandbox.getSandbox().mode).toBe("workspace-write");
    await s.lifecycle.dispose();
  });

  it("preserves other sandbox settings (writablePaths) across a mode switch", async () => {
    const extra = mkdtempSync(join(tempHome, "sbx-extra-"));
    const s = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write", writablePaths: [extra] } },
    });
    expect(s.sandbox.getSandbox().writablePaths).toContain(extra);
    s.sandbox.setSandboxMode("read-only");
    // The operator's writablePaths survive the mode change.
    expect(s.sandbox.getSandbox().writablePaths).toContain(extra);
    await s.lifecycle.dispose();
    rmSync(extra, { recursive: true, force: true });
  });
});

describe("Session — permission presets (setPreset / setPermissionMode)", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "preset-"));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("hot-applies a permission mode to the live session", async () => {
    const s = await createSession({ cwd: workDir });
    expect(s.permissions.setPermissionMode("yolo")).toBe("yolo");
    expect(s.permissions.getPermissionMode()).toBe("yolo");
    await s.lifecycle.dispose();
  });

  it("'safe' preset = ask + read-only sandbox", async () => {
    const s = await createSession({ cwd: workDir });
    const out = s.permissions.setPreset("safe");
    expect(out.preset).toBe("safe");
    expect(out.permissionMode).toBe("ask");
    expect(s.permissions.getPermissionMode()).toBe("ask");
    expect(s.sandbox.getSandbox().mode).toBe("read-only");
    await s.lifecycle.dispose();
  });

  it("'full-access' preset = yolo + sandbox off", async () => {
    const s = await createSession({ cwd: workDir });
    const out = s.permissions.setPreset("full-access");
    expect(out.permissionMode).toBe("yolo");
    expect(s.permissions.getPermissionMode()).toBe("yolo");
    expect(s.sandbox.getSandbox().mode).toBe("off");
    await s.lifecycle.dispose();
  });

  it("'standard' preset = auto-edit + workspace-write, and switching back works", async () => {
    const s = await createSession({ cwd: workDir });
    s.permissions.setPreset("full-access");
    const out = s.permissions.setPreset("standard");
    expect(out.permissionMode).toBe("auto-edit");
    expect(s.permissions.getPermissionMode()).toBe("auto-edit");
    expect(s.sandbox.getSandbox().mode).toBe("workspace-write");
    await s.lifecycle.dispose();
  });
});

describe("read model visibility", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "sbx-"));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });
  const onDarwin = process.platform === "darwin" ? it : it.skip;

  onDarwin("status exposes the host-readable default and the strict opt-in", async () => {
    const open = await createSession({ cwd: workDir });
    expect(open.sandbox.getSandboxStatus().readModel).toBe("open");
    await open.lifecycle.dispose();

    const strict = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write", strictReadModel: true } },
    });
    expect(strict.sandbox.getSandboxStatus().readModel).toBe("strict");
    await strict.lifecycle.dispose();
  });

  onDarwin("sandbox mode off stays silent", async () => {
    const s = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "off" } },
    });
    expect(s.history.getEvents().filter((e) => e.type === "system_notice" && e.kind === "sandbox_legacy_read_model")).toHaveLength(0);
    await s.lifecycle.dispose();
  });

  it("linux exposes the strict read model; other non-darwin platforms do not", async () => {
    if (process.platform === "darwin") return;
    const s = await createSession({ cwd: workDir });
    if (process.platform === "linux") {
      expect(s.sandbox.getSandboxStatus().readModel).toBe("open");
    } else {
      expect(s.sandbox.getSandboxStatus().readModel).toBeUndefined();
    }
    await s.lifecycle.dispose();
  });
});

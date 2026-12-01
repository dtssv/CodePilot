// Session.setSandboxMode: hot-apply a sandbox-mode change to a live session.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSession } from "../src/session/session.js";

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
    expect(s.getSandbox().mode).toBe("workspace-write");
    expect(s.getSandboxStatus().mode).toBe("workspace-write");
    await s.dispose();
  });

  it("hot-applies mode:off to the live session", async () => {
    const s = await createSession({ cwd: workDir });
    const status = s.setSandboxMode("off");
    expect(status.mode).toBe("off");
    // Policy actually re-resolved — not just the status string.
    expect(s.getSandbox().mode).toBe("off");
    // With the sandbox off there is no "unavailable" condition regardless of
    // whether a backend exists on this host.
    expect(status.unavailable).toBe(false);
    await s.dispose();
  });

  it("reports the normalized network posture on the status", async () => {
    const s = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write", network: { mode: "proxy", allow: ["example.com"] } } },
    });
    const status = s.getSandboxStatus();
    expect(status.network).toMatchObject({ mode: "proxy", allowCount: 1 });
    expect(status.network.defaulted).toBeUndefined();
    await s.dispose();
  });

  it("marks a cooperative proxy as partial enforcement", async () => {
    const s = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write", network: "proxy" } },
    });
    const policy = s.getSandbox();
    policy.proxyUrl = "http://127.0.0.1:9999";
    policy.proxyEnforcement = "best-effort";
    const status = s.getSandboxStatus();
    expect(status.network).toMatchObject({ mode: "proxy", enforcement: "best-effort" });
    expect(status.enforcement).toBe("partial");
    expect(status.missing).toContain("network-proxy-os-enforcement");
    await s.dispose();
  });

  it("marks an unenforceable proxy as missing OS network enforcement", async () => {
    const s = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write", network: "proxy" } },
    });
    const policy = s.getSandbox();
    policy.proxyUrl = "http://127.0.0.1:9999";
    policy.proxyEnforcement = "unavailable";
    const status = s.getSandboxStatus();
    expect(status.network.enforcement).toBe("unavailable");
    expect(status.enforcement).toBe("partial");
    expect(status.missing).toContain("network-proxy-os-enforcement");
    await s.dispose();
  });

  it("keeps the running proxy binding across a live mode switch", async () => {
    const s = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write", network: "proxy" } },
    });
    const policy = s.getSandbox();
    policy.proxyUrl = "http://127.0.0.1:9999";
    policy.proxyEnforcement = "best-effort";
    s.setSandboxMode("read-only");
    expect(s.getSandbox().proxyUrl).toBe("http://127.0.0.1:9999");
    expect(s.getSandbox().proxyEnforcement).toBe("best-effort");
    expect(s.getSandboxStatus().network.enforcement).toBe("best-effort");
    await s.dispose();
  });

  it("mirrors the structured unavailable reason on the status", async () => {
    const s = await createSession({ cwd: workDir });
    const status = s.getSandboxStatus();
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
    await s.dispose();
  });

  it("switches off → read-only → workspace-write and the policy follows", async () => {
    const s = await createSession({ cwd: workDir });
    s.setSandboxMode("off");
    expect(s.getSandbox().mode).toBe("off");
    s.setSandboxMode("read-only");
    expect(s.getSandbox().mode).toBe("read-only");
    s.setSandboxMode("workspace-write");
    expect(s.getSandbox().mode).toBe("workspace-write");
    await s.dispose();
  });

  it("preserves other sandbox settings (writablePaths) across a mode switch", async () => {
    const extra = mkdtempSync(join(tempHome, "sbx-extra-"));
    const s = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write", writablePaths: [extra] } },
    });
    expect(s.getSandbox().writablePaths).toContain(extra);
    s.setSandboxMode("read-only");
    // The operator's writablePaths survive the mode change.
    expect(s.getSandbox().writablePaths).toContain(extra);
    await s.dispose();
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
    expect(s.setPermissionMode("yolo")).toBe("yolo");
    expect(s.getPermissionMode()).toBe("yolo");
    await s.dispose();
  });

  it("'safe' preset = ask + read-only sandbox", async () => {
    const s = await createSession({ cwd: workDir });
    const out = s.setPreset("safe");
    expect(out.preset).toBe("safe");
    expect(out.permissionMode).toBe("ask");
    expect(s.getPermissionMode()).toBe("ask");
    expect(s.getSandbox().mode).toBe("read-only");
    await s.dispose();
  });

  it("'full-access' preset = yolo + sandbox off", async () => {
    const s = await createSession({ cwd: workDir });
    const out = s.setPreset("full-access");
    expect(out.permissionMode).toBe("yolo");
    expect(s.getPermissionMode()).toBe("yolo");
    expect(s.getSandbox().mode).toBe("off");
    await s.dispose();
  });

  it("'standard' preset = auto-edit + workspace-write, and switching back works", async () => {
    const s = await createSession({ cwd: workDir });
    s.setPreset("full-access");
    const out = s.setPreset("standard");
    expect(out.permissionMode).toBe("auto-edit");
    expect(s.getPermissionMode()).toBe("auto-edit");
    expect(s.getSandbox().mode).toBe("workspace-write");
    await s.dispose();
  });
});

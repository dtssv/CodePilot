// signOutMcpServer: credential deletion semantics — truthful reporting of
// whether stored credentials existed, and a no-op for never-authorized servers.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clearTokenBundle, loadTokenBundle, saveTokenBundle } from "../src/mcpOAuth.js";
import { signOutMcpServer } from "@codepilot/mcp/mcpRegistry.js";

describe("signOutMcpServer", () => {
  const dirs: string[] = [];
  function tempCwd(): string {
    const d = mkdtempSync(join(tmpdir(), "cp-signout-"));
    dirs.push(d);
    return d;
  }
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it("deletes a stored bundle and reports removed: true", async () => {
    const cwd = tempCwd();
    await saveTokenBundle(cwd, "srv", {
      accessToken: "tok",
      refreshToken: "ref",
    });
    expect(await loadTokenBundle(cwd, "srv")).not.toBeNull();
    const r = await signOutMcpServer("srv", { cwd });
    expect(r).toEqual({ name: "srv", removed: true });
    expect(await loadTokenBundle(cwd, "srv")).toBeNull();
  });

  it("reports removed: false for a server that was never authorized", async () => {
    const cwd = tempCwd();
    const r = await signOutMcpServer("never", { cwd });
    expect(r.removed).toBe(false);
  });

  it("signing out twice is a truthful no-op the second time", async () => {
    const cwd = tempCwd();
    await saveTokenBundle(cwd, "srv", { accessToken: "tok" });
    await signOutMcpServer("srv", { cwd });
    const second = await signOutMcpServer("srv", { cwd });
    expect(second.removed).toBe(false);
  });

  it("rejects an empty server name", async () => {
    await expect(signOutMcpServer("  ", { cwd: tempCwd() })).rejects.toThrow(/name required/);
  });

  it("does not disturb other servers' bundles", async () => {
    const cwd = tempCwd();
    await saveTokenBundle(cwd, "a", { accessToken: "ta" });
    await saveTokenBundle(cwd, "b", { accessToken: "tb" });
    await signOutMcpServer("a", { cwd });
    expect(await loadTokenBundle(cwd, "a")).toBeNull();
    expect((await loadTokenBundle(cwd, "b"))?.accessToken).toBe("tb");
    await clearTokenBundle(cwd, "b");
  });
});

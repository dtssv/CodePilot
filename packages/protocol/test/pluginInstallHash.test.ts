import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PluginTrustStore, uninstallPlugin } from "@codepilot/core";
import { afterEach, describe, expect, it } from "vitest";
import { handlePluginsInspect, handlePluginsInstall } from "../src/server/handlers/plugins.js";

const dirs: string[] = [];
const installed: string[] = [];
afterEach(async () => {
  for (const name of installed.splice(0)) await uninstallPlugin(name).catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sourceDir(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-plugin-rpc-"));
  dirs.push(dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.json"), JSON.stringify({ name, description: "hash test", version: "1.0.0" }));
  writeFileSync(join(dir, "runtime.js"), "export default { name: 'x' };\n");
  return dir;
}

describe("plugins inspect/install hash binding", () => {
  it("inspect returns a content hash and install requires the matching hash", async () => {
    const name = `rpc-hash-${process.pid}-${Date.now()}`;
    const src = sourceDir(name);
    const report = await handlePluginsInspect({ source: src });
    expect(report.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(report.runtimeIsolation).toBe("none");

    await expect(handlePluginsInstall({ source: src })).rejects.toThrow(/expectedHash/);
    await expect(handlePluginsInstall({ source: src, expectedHash: "0".repeat(64) })).rejects.toThrow(/does not match/);

    const installedResult = await handlePluginsInstall({ source: src, expectedHash: report.contentHash });
    installed.push(installedResult.name);
    expect(installedResult.name).toBe(basename(src));
    const store = new PluginTrustStore();
    await store.load();
    expect(store.recorded(name)).toBe(report.contentHash);
  });

  it("rejects install when the source drifts after inspect", async () => {
    const name = `rpc-drift-${process.pid}-${Date.now()}`;
    const src = sourceDir(name);
    const report = await handlePluginsInspect({ source: src });
    writeFileSync(join(src, "runtime.js"), "export default { name: 'tampered' };\n");
    await expect(handlePluginsInstall({ source: src, expectedHash: report.contentHash })).rejects.toThrow(/does not match/);
    const store = new PluginTrustStore();
    await store.load();
    expect(store.recorded(name)).toBeNull();
  });
});

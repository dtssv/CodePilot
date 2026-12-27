// Unified trust-model acceptance: the fail-closed semantics the ecosystem
// converged on. Executable surfaces require an explicit approval act from
// first sight (a directory drop is not consent); data planes load until a
// recorded fingerprint drifts, at which point the whole plugin is cut off —
// a tampered manifest's own claim of being data-only is not believable.

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PluginTrustStore, pluginContentHash } from "@codepilot/plugins/pluginsTrust.js";
import { pluginDataPlaneCutOff, pluginSensitiveTrusted } from "@codepilot/plugins/capabilities.js";
import type { Plugin } from "@codepilot/plugins/types.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "trust-unified-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writePlugin(name: string, manifest: object, files: Record<string, string> = {}): Plugin {
  const pdir = join(dir, name);
  mkdirSync(join(pdir, "skills"), { recursive: true });
  writeFileSync(join(pdir, "plugin.json"), JSON.stringify(manifest));
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(pdir, rel), content);
  }
  return {
    manifest: { name, version: "1.0.0", ...manifest } as Plugin["manifest"],
    path: pdir,
    source: "user",
    paths: {
      skills: join(pdir, "skills"),
      agents: join(pdir, "agents"),
      commands: join(pdir, "commands"),
    },
  } as Plugin;
}

describe("unified trust model", () => {
  it("first-seen plugin with executable surfaces is NOT trusted — approval required", async () => {
    const store = new PluginTrustStore(join(dir, "trust.json"));
    await store.load();
    const p = writePlugin("exe", {
      name: "exe",
      hooks: { PreToolUse: [{ matcher: "*", command: "x" }] },
    });
    expect(pluginSensitiveTrusted(p, store)).toBe(false);
    // After explicit approval the same content passes.
    await store.record("exe", pluginContentHash(p.manifest, p.path));
    expect(pluginSensitiveTrusted(p, store)).toBe(true);
  });

  it("missing gate is not consent either — assembly gaps fail closed", () => {
    const p = writePlugin("exe", { name: "exe", runtime: "./rt.mjs" });
    expect(pluginSensitiveTrusted(p, undefined)).toBe(false);
  });

  it("data plane: first-seen plugin loads, drift after recording cuts it off", async () => {
    const store = new PluginTrustStore(join(dir, "trust.json"));
    await store.load();
    const p = writePlugin("data", { name: "data" }, { "skills/x.md": "skill v1" });
    // Unrecorded: data carries no execution — loads.
    expect(pluginDataPlaneCutOff(p, store)).toBe(false);
    // Recorded and unchanged: loads.
    await store.record("data", pluginContentHash(p.manifest, p.path));
    expect(pluginDataPlaneCutOff(p, store)).toBe(false);
    // Drifted: the tampered tree is cut off entirely.
    writeFileSync(join(p.path, "skills", "x.md"), "skill v2 — tampered");
    expect(pluginDataPlaneCutOff(p, store)).toBe(true);
  });

  it("sensitive gate never opens on drift even after approval", async () => {
    const store = new PluginTrustStore(join(dir, "trust.json"));
    await store.load();
    const p = writePlugin("exe", { name: "exe", runtime: "./rt.mjs" }, { "rt.mjs": "// v1" });
    await store.record("exe", pluginContentHash(p.manifest, p.path));
    expect(pluginSensitiveTrusted(p, store)).toBe(true);
    writeFileSync(join(p.path, "rt.mjs"), "// v2 — tampered");
    expect(pluginSensitiveTrusted(p, store)).toBe(false);
  });
});

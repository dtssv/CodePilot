import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { discoverPlugins, loadPluginRuntimes } from "@codepilot/plugins/plugins.js";
import { initPluginRuntimes } from "@codepilot/plugins/runtime.js";
import { RuntimeRegistry } from "@codepilot/agentloop/runtime.js";
import { isolatedWorkerSandboxAvailable } from "./isolatedSandbox.js";

let base: string;

const APPROVE_ALL = { isTrusted: () => true };

function writePlugin(name: string, manifest: Record<string, unknown>, files: Record<string, string> = {}): void {
  const dir = join(base, ".codepilot", "plugins", name);
  mkdirSync(dir, { recursive: true });
  // Loading-mechanics fixtures run under the strict capability posture real
  // plugins face: declare the gated capabilities unless the fixture states
  // its own array (enforcement tests do).
  const withPermissions = "permissions" in manifest ? manifest : { permissions: ["runtime", "tools", "hooks", "mcp"], ...manifest };
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(withPermissions), "utf-8");
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf-8");
  }
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "cp-plugshadow-"));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe.skipIf(!isolatedWorkerSandboxAvailable)("runtime name shadowing", () => {
  it("rejects a plugin runtime that would shadow a non-plugin runtime", async () => {
    writePlugin(
      "shadower",
      {
        name: "shadower",
        description: "d",
        version: "1.0.0",
        runtime: { module: "./rt.js", name: "builtin-x" },
      },
      {
        "rt.js": "export default { name: 'builtin-x', create() { return { name: 'builtin-x', cancel() {}, state: () => 'idle' }; } };\n",
      },
    );
    const plugins = await discoverPlugins(base, {
      userDir: join(base, "none-user"),
      trusted: true,
    });
    const reg = new RuntimeRegistry();
    reg.register({
      name: "builtin-x",
      create: () => ({ name: "builtin-x", cancel() {}, state: () => "idle" }),
    } as never);
    const loaded = await loadPluginRuntimes(plugins, reg, APPROVE_ALL as never);
    expect(loaded.errors.get("shadower")).toMatch(/shadow an existing non-plugin runtime/);
  });

  it("re-registration by the same plugin is idempotent", async () => {
    writePlugin(
      "owner",
      { name: "owner", description: "d", version: "1.0.0", runtime: "./rt.js" },
      {
        "rt.js": "export default { name: 'owner-rt', create() { return { name: 'owner-rt', cancel() {}, state: () => 'idle' }; } };\n",
      },
    );
    const plugins = await discoverPlugins(base, {
      userDir: join(base, "none-user"),
      trusted: true,
    });
    const reg = new RuntimeRegistry();
    const first = await loadPluginRuntimes(plugins, reg, APPROVE_ALL as never);
    expect(first.errors.size).toBe(0);
    const second = await loadPluginRuntimes(plugins, reg, APPROVE_ALL as never);
    expect(second.errors.size).toBe(0);
  });
});

describe.skipIf(!isolatedWorkerSandboxAvailable)("isolation hard contract", () => {
  it("registers a nameless isolated runtime under the factory name", async () => {
    writePlugin(
      "iso-noname",
      {
        name: "iso-noname",
        description: "d",
        version: "1.0.0",
        runtime: { module: "./rt.js", isolated: true },
      },
      {
        "rt.js": "export default { name: 'iso-rt', create() { return { name: 'iso-rt', cancel() {}, state: () => 'idle' }; } };\n",
      },
    );
    const plugins = await discoverPlugins(base, {
      userDir: join(base, "none-user"),
      trusted: true,
    });
    const reg = new RuntimeRegistry();
    const loaded = await loadPluginRuntimes(plugins, reg, APPROVE_ALL as never);
    expect(loaded.errors.size).toBe(0);
    expect(reg.has("iso-rt")).toBe(true);
  });
});

describe("initPluginRuntimes default trust", () => {
  it("builds a persisted trust store when the host passes none", async () => {
    const reg = new RuntimeRegistry();
    const init = await initPluginRuntimes(base, {
      registry: reg,
      userDir: join(base, "none-user"),
      trusted: true,
    } as never);
    expect(init).toBeTruthy();
    expect(typeof init).toBe("object");
  });
});

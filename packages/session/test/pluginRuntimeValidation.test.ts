import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { discoverPlugins, loadPluginRuntimes } from "@codepilot/plugins/plugins.js";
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

async function loadErrors(): Promise<Map<string, string>> {
  const plugins = await discoverPlugins(base, {
    userDir: join(base, "none-user"),
    trusted: true,
  });
  const reg = new RuntimeRegistry();
  const loaded = await loadPluginRuntimes(plugins, reg, APPROVE_ALL as never);
  return loaded.errors;
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "cp-plugval-"));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe.skipIf(!isolatedWorkerSandboxAvailable)("plugin runtime factory validation", () => {
  it("rejects a module with no RuntimeFactory export", async () => {
    writePlugin(
      "no-factory",
      {
        name: "no-factory",
        description: "d",
        version: "1.0.0",
        runtime: "./rt.js",
      },
      {
        "rt.js": "export const unrelated = 1;\n",
      },
    );
    const errors = await loadErrors();
    expect(errors.get("no-factory")).toMatch(/must export a RuntimeFactory/);
  });

  it("rejects a factory without a create function", async () => {
    writePlugin(
      "no-create",
      {
        name: "no-create",
        description: "d",
        version: "1.0.0",
        runtime: "./rt.js",
      },
      {
        "rt.js": "export default { name: 'x-runtime' };\n",
      },
    );
    const errors = await loadErrors();
    expect(errors.get("no-create")).toMatch(/has no create\(deps\) function/);
  });

  it("rejects a factory with no discoverable name", async () => {
    writePlugin(
      "no-name",
      {
        name: "no-name",
        description: "d",
        version: "1.0.0",
        runtime: "./rt.js",
      },
      {
        "rt.js": "export default { create() { return { name: 'x', cancel() {}, state: () => 'idle' }; } };\n",
      },
    );
    const errors = await loadErrors();
    expect(errors.get("no-name")).toMatch(/has no name/);
  });

  it("rejects the reserved runtime name default", async () => {
    writePlugin(
      "reserved",
      {
        name: "reserved",
        description: "d",
        version: "1.0.0",
        runtime: "./rt.js",
      },
      {
        "rt.js": "export default { name: 'default', create() { return { name: 'default', cancel() {}, state: () => 'idle' }; } };\n",
      },
    );
    const errors = await loadErrors();
    expect(errors.get("reserved")).toMatch(/reserved for the built-in agent loop/);
  });

  it("reports a missing runtime module file", async () => {
    writePlugin("missing-mod", {
      name: "missing-mod",
      description: "d",
      version: "1.0.0",
      runtime: "./nope.js",
    });
    const errors = await loadErrors();
    expect(errors.get("missing-mod")).toMatch(/runtime module not found/);
  });
});

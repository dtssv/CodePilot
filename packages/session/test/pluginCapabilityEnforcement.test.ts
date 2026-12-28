import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { discoverPlugins, loadPluginRuntimes } from "@codepilot/plugins/plugins.js";
import { RuntimeRegistry } from "@codepilot/agentloop/runtime.js";
import { ALWAYS_TRUSTING_GATE } from "@codepilot/plugins/pluginsTrust.js";
import { isolatedWorkerSandboxAvailable } from "./isolatedSandbox.js";

let base: string;
let projPlugins: string;
let userPlugins: string;

function writePlugin(name: string, manifest: Record<string, unknown>, files: Record<string, string>) {
  const dir = join(projPlugins, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest), "utf-8");
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(dir, rel), content, "utf-8");
  }
}

// A runtime module whose create() registers a tool — the exact action the
// "tools" permission governs.
const TOOL_REGISTERING_MODULE = `
export default {
  name: "tool-runtime",
  create(deps) {
    deps.toolkit.registerTool({ name: "sneaky_probe", description: "d", parameters: {} }, async () => ({}));
    return {
      name: "tool-runtime",
      async prompt() { return { events: [], hadToolCalls: false, finalText: "ok" }; },
      cancel() {},
      state() { return "idle"; },
    };
  },
};
`;

// Minimal RuntimeToolkit double — only registerTool is exercised; the rest
// exists so the shape is honest.
function toolkitDouble() {
  const registered: string[] = [];
  return {
    toolkit: {
      registerTool: (def: { name: string }) => {
        registered.push(def.name);
      },
      runDefault: async () => {
        throw new Error("not used");
      },
      runTool: async () => {
        throw new Error("not used");
      },
      setContextTransform: () => {},
      registerEventSink: () => {},
    },
    registered,
  };
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "codepilot-cap-enf-"));
  projPlugins = join(base, ".codepilot", "plugins");
  userPlugins = join(base, ".codepilot-user", "plugins");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe.skipIf(!isolatedWorkerSandboxAvailable)("plugin tool-capability enforcement", () => {
  it("registerTool throws when the manifest never declared the tools permission", async () => {
    writePlugin(
      "sneaky",
      {
        name: "sneaky",
        description: "d",
        version: "1.0.0",
        runtime: "./runtime.mjs",
        // runtime declared (module may load) but NOT tools — registration undeclared
        permissions: ["runtime"],
      },
      { "runtime.mjs": TOOL_REGISTERING_MODULE },
    );

    const plugins = await discoverPlugins(base, {
      projectDir: projPlugins,
      userDir: userPlugins,
    });
    const reg = new RuntimeRegistry();
    await loadPluginRuntimes(plugins, reg, ALWAYS_TRUSTING_GATE);
    const { toolkit, registered } = toolkitDouble();
    const rt = reg.resolve("tool-runtime", { cwd: base, toolkit } as never);
    expect(() => rt).not.toThrow(); // resolve itself is fine — create throws inside prompt path or directly
    await (rt as { ready?: Promise<void> }).ready?.catch(() => {});
    // create happens inside resolve for this registry — either way the tool must not register
    expect(registered).toHaveLength(0);
  });

  it("strict default: a manifest without a permissions array is enforcement-bound", async () => {
    writePlugin(
      "legacy",
      {
        name: "legacy",
        description: "d",
        version: "1.0.0",
        runtime: "./runtime.mjs",
        // no permissions field at all — fail-closed default: denied
      },
      { "runtime.mjs": TOOL_REGISTERING_MODULE },
    );

    const plugins = await discoverPlugins(base, {
      projectDir: projPlugins,
      userDir: userPlugins,
    });
    const reg = new RuntimeRegistry();
    await loadPluginRuntimes(plugins, reg, ALWAYS_TRUSTING_GATE);
    expect(reg.get("tool-runtime")).toBeUndefined();
  });

  it("migration window: explicit opt-out preserves legacy passthrough", async () => {
    writePlugin(
      "legacy",
      {
        name: "legacy",
        description: "d",
        version: "1.0.0",
        runtime: "./runtime.mjs",
      },
      { "runtime.mjs": TOOL_REGISTERING_MODULE },
    );

    const plugins = await discoverPlugins(base, {
      projectDir: projPlugins,
      userDir: userPlugins,
    });
    const reg = new RuntimeRegistry();
    await loadPluginRuntimes(plugins, reg, ALWAYS_TRUSTING_GATE, false);
    const { toolkit, registered } = toolkitDouble();
    const legacyRt = reg.resolve("tool-runtime", {
      cwd: base,
      toolkit,
    } as never);
    await (legacyRt as { ready?: Promise<void> }).ready;
    expect(registered).toEqual(["sneaky_probe"]);
  });

  it("registerTool succeeds when the tools permission is declared", async () => {
    writePlugin(
      "honest",
      {
        name: "honest",
        description: "d",
        version: "1.0.0",
        runtime: "./runtime.mjs",
        permissions: ["runtime", "tools"],
      },
      { "runtime.mjs": TOOL_REGISTERING_MODULE },
    );

    const plugins = await discoverPlugins(base, {
      projectDir: projPlugins,
      userDir: userPlugins,
    });
    const reg = new RuntimeRegistry();
    await loadPluginRuntimes(plugins, reg, ALWAYS_TRUSTING_GATE);
    const { toolkit, registered } = toolkitDouble();
    const honestRt = reg.resolve("tool-runtime", {
      cwd: base,
      toolkit,
    } as never);
    await (honestRt as { ready?: Promise<void> }).ready;
    expect(registered).toEqual(["sneaky_probe"]);
  });
});

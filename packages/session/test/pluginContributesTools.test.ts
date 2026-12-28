// Declarative tool contribution (manifest `contributes.tools`): modules
// export ToolDef-shaped values, load-time validation enforces the contract,
// and the capability gate treats the channel exactly like programmatic
// registerTool.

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

function writePlugin(root: string, name: string, manifest: Record<string, unknown>, files: Record<string, string> = {}) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest), "utf-8");
  for (const [rel, content] of Object.entries(files)) {
    writeFileSync(join(dir, rel), content, "utf-8");
  }
  return dir;
}

const FACTORY_MODULE = `
export default {
  name: "demo-runtime",
  create(deps) {
    return {
      name: "demo-runtime",
      async prompt() { return { events: [], hadToolCalls: false, finalText: "ok" }; },
      cancel() {},
      state() { return "idle"; },
    };
  },
};
`;

const TOOL_MODULE = `
export default {
  name: "demo_echo",
  description: "echoes input",
  parameters: { type: "object", properties: { text: { type: "string" } } },
  async execute(input) { return { content: "echo:" + JSON.stringify(input) }; },
};
`;

function capturingToolkit() {
  const registered: Array<Record<string, unknown>> = [];
  const toolkit = {
    registerTool: (def: Record<string, unknown>) => {
      registered.push(def);
    },
    runDefault: () => {
      throw new Error("unused");
    },
    runTool: () => {
      throw new Error("unused");
    },
    setContextTransform: () => {},
    registerEventSink: () => {},
  };
  return { registered, toolkit };
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "codepilot-contrib-"));
  projPlugins = join(base, ".codepilot", "plugins");
  userPlugins = join(base, ".codepilot-user", "plugins");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe.skipIf(!isolatedWorkerSandboxAvailable)("contributes.tools declarative channel", () => {
  it("registers tool defs exported by declared modules (in-process path)", async () => {
    writePlugin(
      projPlugins,
      "myplugin",
      {
        name: "myplugin",
        description: "d",
        version: "1.0.0",
        runtime: "./runtime.mjs",
        permissions: ["runtime", "tools"],
        contributes: { tools: ["./echoTool.mjs"] },
      },
      { "runtime.mjs": FACTORY_MODULE, "echoTool.mjs": TOOL_MODULE },
    );

    const plugins = await discoverPlugins(base, {
      projectDir: projPlugins,
      userDir: userPlugins,
    });
    const reg = new RuntimeRegistry();
    const result = await loadPluginRuntimes(plugins, reg, ALWAYS_TRUSTING_GATE);
    expect(result.errors.size).toBe(0);

    const { registered, toolkit } = capturingToolkit();
    const factory = reg.get("demo-runtime")!;
    const rt = factory.create({ toolkit, cwd: base } as never);
    await (rt as { ready?: Promise<void> }).ready;
    expect(registered.map((d) => d.name)).toContain("demo_echo");
  });

  it("a declared module with no valid export fails the load with attribution", async () => {
    writePlugin(
      projPlugins,
      "myplugin",
      {
        name: "myplugin",
        description: "d",
        version: "1.0.0",
        runtime: "./runtime.mjs",
        permissions: ["runtime", "tools"],
        contributes: { tools: ["./empty.mjs"] },
      },
      {
        "runtime.mjs": FACTORY_MODULE,
        "empty.mjs": "export const nothing = 42;\n",
      },
    );

    const plugins = await discoverPlugins(base, {
      projectDir: projPlugins,
      userDir: userPlugins,
    });
    const reg = new RuntimeRegistry();
    const result = await loadPluginRuntimes(plugins, reg, ALWAYS_TRUSTING_GATE);
    const err = result.errors.get("myplugin") ?? "";
    expect(err).toMatch(/no valid tool definitions/);
    expect(err).toMatch(/empty\.mjs/);
  });

  it("contributes.tools without the tools permission is refused before any import", async () => {
    writePlugin(
      projPlugins,
      "myplugin",
      {
        name: "myplugin",
        description: "d",
        version: "1.0.0",
        runtime: "./runtime.mjs",
        permissions: ["runtime"],
        contributes: { tools: ["./echoTool.mjs"] },
      },
      { "runtime.mjs": FACTORY_MODULE, "echoTool.mjs": TOOL_MODULE },
    );

    const plugins = await discoverPlugins(base, {
      projectDir: projPlugins,
      userDir: userPlugins,
    });
    const reg = new RuntimeRegistry();
    const result = await loadPluginRuntimes(plugins, reg, ALWAYS_TRUSTING_GATE, true);
    const err = result.errors.get("myplugin") ?? "";
    expect(err).toMatch(/contributes\.tools without the "tools" permission/);
  });

  it("array and named tool exports are all collected", async () => {
    const MULTI_TOOL_MODULE = `
export const tools = [
  { name: "multi_a", description: "a", parameters: {}, async execute() { return { content: "a" }; } },
  { name: "multi_b", description: "b", parameters: {}, async execute() { return { content: "b" }; } },
];
`;
    writePlugin(
      projPlugins,
      "myplugin",
      {
        name: "myplugin",
        description: "d",
        version: "1.0.0",
        runtime: "./runtime.mjs",
        permissions: ["runtime", "tools"],
        contributes: { tools: ["./multi.mjs"] },
      },
      { "runtime.mjs": FACTORY_MODULE, "multi.mjs": MULTI_TOOL_MODULE },
    );

    const plugins = await discoverPlugins(base, {
      projectDir: projPlugins,
      userDir: userPlugins,
    });
    const reg = new RuntimeRegistry();
    const result = await loadPluginRuntimes(plugins, reg, ALWAYS_TRUSTING_GATE);
    expect(result.errors.size).toBe(0);
    const { registered, toolkit } = capturingToolkit();
    const rt = reg.get("demo-runtime")!.create({ toolkit, cwd: base } as never);
    await (rt as { ready?: Promise<void> }).ready;
    const names = registered.map((d) => d.name);
    expect(names).toContain("multi_a");
    expect(names).toContain("multi_b");
  });
});

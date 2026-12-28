// Compatibility experiment for the isolated-by-default decision: every
// runtime-carrying example plugin exercised through the real loading path in
// isolated mode, measuring bridge coverage of its actual behavior.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { loadPluginRuntimes } from "@codepilot/plugins/runtime.js";
import { RuntimeRegistry } from "@codepilot/agentloop/runtime.js";
import { ALWAYS_TRUSTING_GATE } from "@codepilot/plugins/pluginsTrust.js";
import { isolatedWorkerSandboxAvailable } from "./isolatedSandbox.js";

const PLUGINS_ROOT = join(__dirname, "../../../plugins");
const RUNTIME_PLUGINS = ["runtime-example", "sink-example", "tools-example"];

function loadIsolated(name: string) {
  const dir = join(PLUGINS_ROOT, name);
  const manifest = JSON.parse(readFileSync(join(dir, "plugin.json"), "utf-8"));
  manifest.runtime = { ...manifest.runtime, isolated: true };
  const plugins = new Map([[name, { manifest, path: dir, source: "user", resourceDirs: {} } as never]]);
  const registry = new RuntimeRegistry();
  return {
    registry,
    loaded: loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE),
    dir,
  };
}

function stubToolkit(registrar?: (def: never) => void) {
  return {
    version: 4 as const,
    registerTool: (def: never) => registrar?.(def),
    setContextTransform: () => {},
    registerEventSink: () => {},
    runDefault: async () => ({ events: [], stopReason: "end_turn" }),
    runTool: async () => ({ content: "stub-tool-output", isError: false }),
    redactToolOutput: (t: string) => t,
    visibleTools: () => [],
  } as never;
}

describe.skipIf(!isolatedWorkerSandboxAvailable)("isolated compatibility experiment", () => {
  for (const name of RUNTIME_PLUGINS) {
    it(`${name}: loads and prompts in isolation`, async () => {
      const { registry, loaded, dir } = loadIsolated(name);
      const res = await loaded;
      expect([...res.errors.entries()]).toEqual([]);
      const rtName = [...res.registered.values()][0]!;
      const rt = registry.resolve(rtName, { cwd: dir, toolkit: stubToolkit() });
      const out = await rt.prompt({ text: "compat probe" }, {
        cwd: dir,
        onEvent: () => {},
      } as never);
      expect(out).toBeTypeOf("object");
    }, 30_000);
  }

  it("tools-example: contributed tool executes in isolation", async () => {
    const { registry, loaded, dir } = loadIsolated("tools-example");
    const res = await loaded;
    const rtName = [...res.registered.values()][0]!;
    const tools = new Map<string, (input: unknown) => Promise<unknown>>();
    const rt = registry.resolve(rtName, {
      cwd: dir,
      toolkit: stubToolkit((def: never) => {
        tools.set((def as { name: string }).name, (def as { execute: never }).execute);
      }),
    });
    await rt.prompt({ text: "x" }, { cwd: dir, onEvent: () => {} } as never);
    for (let i = 0; i < 40 && !tools.has("reverse_text"); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(tools.has("reverse_text")).toBe(true);
    const out = (await tools.get("reverse_text")!({ text: "abc" })) as {
      content: string;
    };
    expect(out.content).toBe("cba");
  }, 30_000);
});

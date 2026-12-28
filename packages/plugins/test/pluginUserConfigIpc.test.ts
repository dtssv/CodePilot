// Plugin userConfig over IPC: the runtime worker reads its resolved config
// through the toolkit, read-only. End-to-end through a real child process —
// the wire is the contract, so the test crosses it.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { IsolatedPluginRuntime } from "../src/isolatedRuntime.js";
import { isolatedWorkerSandboxAvailable } from "./isolatedSandbox.js";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** A fixture runtime whose entire behavior is reading its userConfig and
 * handing it back through the prompt result — the smallest possible witness
 * for the IPC delivery chain. */
function writeFixtureRuntime(): string {
  dir = mkdtempSync(join(tmpdir(), "cp-ucfg-"));
  const mod = join(dir, "runtime.mjs");
  writeFileSync(
    mod,
    `class ConfigReader {
      name = "config-reader";
      #toolkit;
      constructor(toolkit) { this.#toolkit = toolkit; }
      async prompt(_input, deps) {
        const cfg = this.#toolkit.getUserConfig ? this.#toolkit.getUserConfig() : null;
        let frozen = false;
        try { cfg.region = "mutated"; } catch { frozen = true; }
        return {
          events: [],
          stopReason: "end_turn",
          seenConfig: cfg ? { ...cfg } : null,
          mutationResisted: frozen || (cfg && cfg.region !== "mutated"),
        };
      }
    }
    export default {
      name: "config-reader",
      create({ toolkit }) { return new ConfigReader(toolkit); },
    };
    `,
  );
  return mod;
}

describe.skipIf(!isolatedWorkerSandboxAvailable)("plugin userConfig delivery over IPC", () => {
  it("the worker toolkit serves the resolved values, frozen against mutation", async () => {
    const mod = writeFixtureRuntime();
    const runtime = new IsolatedPluginRuntime(
      "config-reader",
      mod,
      {
        runDefault: async () => ({ events: [], stopReason: "end_turn" }),
        runTool: async () => ({ content: "", isError: false }),
        registerTool: () => {},
      },
      [],
      { region: "eu", retries: 5 },
    );
    const result = (await runtime.prompt(
      { text: "hi" },
      {
        systemPrompt: { staticPrefix: "s", dynamicSuffix: "", full: "s" },
        agentMode: "agent",
      },
    )) as {
      seenConfig?: Record<string, unknown> | null;
      mutationResisted?: boolean;
    };
    expect(result.seenConfig).toEqual({ region: "eu", retries: 5 });
    expect(result.mutationResisted).toBe(true);
    runtime.dispose();
  }, 30_000);

  it("a plugin without userConfig sees an empty object, not a crash", async () => {
    const mod = writeFixtureRuntime();
    const runtime = new IsolatedPluginRuntime("config-reader", mod, {
      runDefault: async () => ({ events: [], stopReason: "end_turn" }),
      runTool: async () => ({ content: "", isError: false }),
      registerTool: () => {},
    });
    const result = (await runtime.prompt(
      { text: "hi" },
      {
        systemPrompt: { staticPrefix: "s", dynamicSuffix: "", full: "s" },
        agentMode: "agent",
      },
    )) as { seenConfig?: Record<string, unknown> | null };
    expect(result.seenConfig).toEqual({});
    runtime.dispose();
  }, 30_000);
});

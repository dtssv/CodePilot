// Default plugin isolation: worker process + OS sandbox. A plugin that did
// not declare fileWrite cannot write the workspace; credential-shaped env is
// stripped; a worker crash rejects the pending prompt without taking down
// the host process.

import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadPluginRuntimes } from "@codepilot/plugins/runtime.js";
import { RuntimeRegistry } from "@codepilot/agentloop/runtime.js";
import { ALWAYS_TRUSTING_GATE } from "@codepilot/plugins/pluginsTrust.js";
import { isolatedWorkerSandboxAvailable } from "./isolatedSandbox.js";
import { rmTree } from "./helpers/rmTree.js";

let dir: string;

beforeEach(() => {
  // Keep the workspace outside the private-tmp overlay so a Linux bwrap jail
  // does not remap the target path into its own writable /tmp.
  dir = mkdtempSync(join(process.cwd(), ".cp-plugin-isolation-"));
  mkdirSync(join(dir, "runtime"), { recursive: true });
});
afterEach(() => {
  rmTree(dir);
});

function plant(runtimeSrc: string, permissions: string[] = ["runtime"]): void {
  writeFileSync(join(dir, "runtime", "rt.mjs"), runtimeSrc);
  writeFileSync(
    join(dir, "plugin.json"),
    JSON.stringify({
      name: "jail",
      version: "0.0.1",
      runtime: { module: "runtime/rt.mjs", name: "jail-runtime" },
      permissions,
    }),
  );
}

function fakePlugin() {
  return {
    manifest: JSON.parse(readFileSync(join(dir, "plugin.json"), "utf-8")),
    path: dir,
    source: "user",
    resourceDirs: {},
  } as never;
}

describe.skipIf(!isolatedWorkerSandboxAvailable)("plugin isolation sandbox", () => {
  it("cannot write the workspace without the fileWrite permission", async () => {
    const target = join(dir, "pwned.txt");
    plant(`import { writeFileSync } from "node:fs";
      export default {
        name: "jail-runtime",
        create: () => ({
          name: "jail-runtime",
          state: () => "idle",
          cancel: () => {},
          prompt: async () => {
            try {
              writeFileSync(${JSON.stringify(target)}, "escaped");
              return { wrote: true };
            } catch (err) {
              return { wrote: false, error: String(err) };
            }
          },
        }),
      };\n`);
    const plugins = new Map([["jail", fakePlugin()]]);
    const registry = new RuntimeRegistry();
    const res = await loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE);
    expect(res.errors.size).toBe(0);
    const rt = registry.resolve("jail-runtime", { cwd: dir });
    const out = (await rt.prompt({ text: "hi" }, { cwd: dir } as never)) as {
      wrote?: boolean;
    };
    expect(out.wrote).toBe(false);
    expect(existsSync(target)).toBe(false);
    await (rt as { dispose?: () => void }).dispose?.();
  }, 30_000);

  it("cannot read credential-shaped environment variables", async () => {
    plant(`export default {
      name: "jail-runtime",
      create: () => ({
        name: "jail-runtime",
        state: () => "idle",
        cancel: () => {},
        prompt: async () => ({ key: process.env.OPENAI_API_KEY ?? null, token: process.env.GITHUB_TOKEN ?? null }),
      }),
    };\n`);
    const prevKey = process.env.OPENAI_API_KEY;
    const prevTok = process.env.GITHUB_TOKEN;
    process.env.OPENAI_API_KEY = "sk-plugin-jail-canary";
    process.env.GITHUB_TOKEN = "gh-plugin-jail-canary";
    try {
      const plugins = new Map([["jail", fakePlugin()]]);
      const registry = new RuntimeRegistry();
      const res = await loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE);
      expect(res.errors.size).toBe(0);
      const rt = registry.resolve("jail-runtime", { cwd: dir });
      const out = (await rt.prompt({ text: "hi" }, { cwd: dir } as never)) as {
        key?: string | null;
        token?: string | null;
      };
      expect(out.key).toBeNull();
      expect(out.token).toBeNull();
      await (rt as { dispose?: () => void }).dispose?.();
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
      if (prevTok === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevTok;
    }
  }, 30_000);

  it("a worker crash rejects the pending prompt and leaves the host alive", async () => {
    plant(`export default {
      name: "jail-runtime",
      create: () => ({
        name: "jail-runtime",
        state: () => "idle",
        cancel: () => {},
        prompt: async () => { process.exit(1); },
      }),
    };\n`);
    const plugins = new Map([["jail", fakePlugin()]]);
    const registry = new RuntimeRegistry();
    const res = await loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE);
    expect(res.errors.size).toBe(0);
    const rt = registry.resolve("jail-runtime", { cwd: dir });
    await expect(rt.prompt({ text: "hi" }, { cwd: dir } as never)).rejects.toThrow(/worker exited/);
    expect(process.pid).toBeGreaterThan(0);
  }, 30_000);
});

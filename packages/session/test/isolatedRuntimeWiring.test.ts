// The real loading path: a plugin declaring runtime.isolated executes its
// factory in the worker process, never in-host.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeRegistry } from "@codepilot/agentloop/runtime.js";
import { ALWAYS_TRUSTING_GATE } from "@codepilot/plugins/pluginsTrust.js";
import { loadPluginRuntimes } from "@codepilot/plugins/runtime.js";
import { afterAll, describe, expect, it } from "vitest";
import { isolatedWorkerSandboxAvailable } from "./isolatedSandbox.js";

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const c of cleanups) c();
});

function plantPlugin(
  isolated: boolean,
  opts: { permissions?: string[]; source?: "user" | "project" } = {},
): {
  dir: string;
  manifest: Record<string, unknown>;
  source: "user" | "project";
} {
  const dir = mkdtempSync(join(tmpdir(), "cp-iso-plug-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "runtime"), { recursive: true });
  writeFileSync(
    join(dir, "runtime", "rt.mjs"),
    `export default {
      name: "echo-runtime",
      create: () => ({
        name: "echo-runtime",
        state: () => "idle",
        cancel: () => {},
        prompt: async (input, deps) => ({
          events: [],
          stopReason: "end_turn",
          pidEvidence: process.pid,
          sawCwd: deps.cwd ?? null,
        }),
      }),
    };\n`,
  );
  const permissions = opts.permissions ?? ["runtime", "tools", ...(isolated ? [] : ["inProcessRuntime"])];
  const manifest: Record<string, unknown> = {
    name: "echo",
    version: "0.0.1",
    runtime: { module: "runtime/rt.mjs", name: "echo-runtime", isolated },
    permissions,
  };
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest));
  return { dir, manifest, source: opts.source ?? "user" };
}

function fakePlugin(dir: string, manifest: Record<string, unknown>, source: "user" | "project" = "user") {
  return {
    manifest,
    path: dir,
    source,
    resourceDirs: {},
  } as never;
}

describe("isolated runtime loading", () => {
  it.skipIf(!isolatedWorkerSandboxAvailable)(
    "isolated:true executes prompt in a different process",
    async () => {
      const { dir, manifest } = plantPlugin(true);
      const plugins = new Map([["echo", fakePlugin(dir, manifest)]]);
      const registry = new RuntimeRegistry();
      const res = await loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE);
      expect(res.errors.size).toBe(0);
      const rt = registry.resolve("echo-runtime", { cwd: dir });
      const out = (await rt.prompt({ text: "hi" }, { cwd: dir } as never)) as {
        pidEvidence?: number;
      };
      expect(out.pidEvidence).toBeTypeOf("number");
      expect(out.pidEvidence).not.toBe(process.pid);
    },
    30_000,
  );

  it.skipIf(!isolatedWorkerSandboxAvailable)(
    "defaults to isolation when the manifest omits isolated",
    async () => {
      const { dir, manifest } = plantPlugin(true);
      (manifest.runtime as { isolated?: boolean }).isolated = undefined;
      delete (manifest.runtime as { isolated?: boolean }).isolated;
      const plugins = new Map([["echo", fakePlugin(dir, manifest)]]);
      const registry = new RuntimeRegistry();
      const res = await loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE);
      expect(res.errors.size).toBe(0);
      const rt = registry.resolve("echo-runtime", { cwd: dir });
      const out = (await rt.prompt({ text: "hi" }, { cwd: dir } as never)) as {
        pidEvidence?: number;
      };
      expect(out.pidEvidence).not.toBe(process.pid);
    },
    30_000,
  );

  it("counterfactual: in-process loading runs in THIS process with explicit opt-in", async () => {
    const { dir, manifest } = plantPlugin(false);
    const plugins = new Map([["echo", fakePlugin(dir, manifest)]]);
    const registry = new RuntimeRegistry();
    const res = await loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE);
    expect(res.errors.size).toBe(0);
    const rt = registry.resolve("echo-runtime", { cwd: dir });
    const out = (await rt.prompt({ text: "hi" }, { cwd: dir } as never)) as {
      pidEvidence?: number;
    };
    expect(out.pidEvidence).toBe(process.pid);
  }, 15_000);

  it("rejects isolated:false unless the inProcessRuntime permission is explicitly declared", async () => {
    const { dir, manifest } = plantPlugin(false, { permissions: ["runtime", "tools"] });
    const plugins = new Map([["echo", fakePlugin(dir, manifest)]]);
    const registry = new RuntimeRegistry();
    const res = await loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE);
    expect(res.registered.size).toBe(0);
    expect(res.errors.get("echo")).toMatch(/inProcessRuntime/);
    expect(() => registry.resolve("echo-runtime", { cwd: dir })).toThrow();
  }, 15_000);

  it("rejects project plugins that opt out of worker isolation even with the permission", async () => {
    const { dir, manifest } = plantPlugin(false, { source: "project" });
    const plugins = new Map([["echo", fakePlugin(dir, manifest, "project")]]);
    const registry = new RuntimeRegistry();
    const res = await loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE);
    expect(res.registered.size).toBe(0);
    expect(res.errors.get("echo")).toMatch(/project plugins must run isolated/);
  }, 15_000);

  it("an isolated:false plugin still requires content trust approval", async () => {
    const { dir, manifest } = plantPlugin(false);
    const plugins = new Map([["echo", fakePlugin(dir, manifest)]]);
    const registry = new RuntimeRegistry();
    const res = await loadPluginRuntimes(plugins, registry, {
      isTrusted: () => false,
      recorded: () => null,
    });
    expect(res.registered.size).toBe(0);
    expect(res.errors.get("echo")).toMatch(/not approved/);
  }, 15_000);

  it("capability report discloses the selected runtime isolation posture", async () => {
    const { describePluginCapabilities } = await import("@codepilot/plugins/capabilities.js");
    const { dir, manifest } = plantPlugin(false);
    const report = await describePluginCapabilities(manifest as never, dir);
    expect(report.runtimeIsolation).toBe("in-process");
    expect(report.summary).toMatch(/in-process/);
    const isolated = await describePluginCapabilities(
      { ...(manifest as Record<string, unknown>), runtime: { module: "runtime/rt.mjs", name: "echo-runtime" } } as never,
      dir,
    );
    expect(isolated.runtimeIsolation).toBe("isolated");
    expect(isolated.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("plugin runtime disposal", () => {
  it.skipIf(!isolatedWorkerSandboxAvailable)(
    "dispose kills the worker child — repeated load/dispose leaves no processes",
    async () => {
      const { dir, manifest } = plantPlugin(true);
      const plugins = new Map([["echo", fakePlugin(dir, manifest)]]);
      const registry = new RuntimeRegistry();
      const res = await loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE);
      expect(res.errors.size).toBe(0);
      const rt = registry.resolve("echo-runtime", { cwd: dir });
      const out = (await rt.prompt({ text: "hi" }, { cwd: dir } as never)) as {
        pidEvidence?: number;
      };
      expect(out.pidEvidence).toBeTypeOf("number");
      expect(out.pidEvidence).not.toBe(process.pid);
      const hostPid = (rt as { hostPid?: number }).hostPid!;
      expect(hostPid).toBeTypeOf("number");

      expect(pidAlive(hostPid)).toBe(true);
      await (rt as { dispose?: () => void | Promise<void> }).dispose?.();
      // kill() is async signal delivery — the exit reaps within a moment.
      await waitFor(() => !pidAlive(hostPid), 5_000);
      expect(pidAlive(hostPid)).toBe(false);
    },
    30_000,
  );

  it.skipIf(!isolatedWorkerSandboxAvailable)(
    "dispose is idempotent — a second call is a no-op",
    async () => {
      const { dir, manifest } = plantPlugin(true);
      const plugins = new Map([["echo", fakePlugin(dir, manifest)]]);
      const registry = new RuntimeRegistry();
      await loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE);
      const rt = registry.resolve("echo-runtime", { cwd: dir });
      const d = (rt as { dispose?: () => void | Promise<void> }).dispose;
      expect(typeof d).toBe("function");
      await d!.call(rt);
      await d!.call(rt);
    },
    30_000,
  );
});

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(cond: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

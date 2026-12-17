// The real loading path: a plugin declaring runtime.isolated executes its
// factory in the worker process, never in-host.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { loadPluginRuntimes } from "@codepilot/plugins/runtime.js";
import { RuntimeRegistry } from "@codepilot/agentloop/runtime.js";
import { ALWAYS_TRUSTING_GATE } from "@codepilot/plugins/plugins-trust.js";

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const c of cleanups) c();
});

function plantPlugin(isolated: boolean): { dir: string; manifest: Record<string, unknown> } {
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
  const manifest: Record<string, unknown> = {
    name: "echo",
    version: "0.0.1",
    runtime: { module: "runtime/rt.mjs", name: "echo-runtime", isolated },
    permissions: ["runtime", "tools"],
  };
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest));
  return { dir, manifest };
}

function fakePlugin(dir: string, manifest: Record<string, unknown>) {
  return {
    manifest,
    path: dir,
    source: "user",
    resourceDirs: {},
  } as never;
}

describe("isolated runtime loading", () => {
  it("isolated:true executes prompt in a different process", async () => {
    const { dir, manifest } = plantPlugin(true);
    const plugins = new Map([["echo", fakePlugin(dir, manifest)]]);
    const registry = new RuntimeRegistry();
    const res = await loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE);
    expect(res.errors.size).toBe(0);
    const rt = registry.resolve("echo-runtime", { cwd: dir });
    const out = (await rt.prompt({ text: "hi" }, { cwd: dir } as never)) as { pidEvidence?: number };
    expect(out.pidEvidence).toBeTypeOf("number");
    expect(out.pidEvidence).not.toBe(process.pid);
  }, 30_000);

  it("counterfactual: in-process loading runs in THIS process", async () => {
    const { dir, manifest } = plantPlugin(false);
    const plugins = new Map([["echo", fakePlugin(dir, manifest)]]);
    const registry = new RuntimeRegistry();
    const res = await loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE);
    expect(res.errors.size).toBe(0);
    const rt = registry.resolve("echo-runtime", { cwd: dir });
    const out = (await rt.prompt({ text: "hi" }, { cwd: dir } as never)) as { pidEvidence?: number };
    expect(out.pidEvidence).toBe(process.pid);
  }, 15_000);
});

describe("plugin runtime disposal", () => {
  it("dispose kills the worker child — repeated load/dispose leaves no processes", async () => {
    const { dir, manifest } = plantPlugin(true);
    const plugins = new Map([["echo", fakePlugin(dir, manifest)]]);
    const registry = new RuntimeRegistry();
    const res = await loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE);
    expect(res.errors.size).toBe(0);
    const rt = registry.resolve("echo-runtime", { cwd: dir });
    const out = (await rt.prompt({ text: "hi" }, { cwd: dir } as never)) as { pidEvidence?: number };
    const childPid = out.pidEvidence!;
    expect(childPid).toBeTypeOf("number");

    const aliveBefore = pidAlive(childPid);
    expect(aliveBefore).toBe(true);
    await (rt as { dispose?: () => void | Promise<void> }).dispose?.();
    // kill() is async signal delivery — the exit reaps within a moment.
    await waitFor(() => !pidAlive(childPid), 5_000);
    expect(pidAlive(childPid)).toBe(false);
  }, 30_000);

  it("dispose is idempotent — a second call is a no-op", async () => {
    const { dir, manifest } = plantPlugin(true);
    const plugins = new Map([["echo", fakePlugin(dir, manifest)]]);
    const registry = new RuntimeRegistry();
    await loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE);
    const rt = registry.resolve("echo-runtime", { cwd: dir });
    const d = (rt as { dispose?: () => void | Promise<void> }).dispose;
    expect(typeof d).toBe("function");
    await d!.call(rt);
    await d!.call(rt);
  }, 30_000);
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

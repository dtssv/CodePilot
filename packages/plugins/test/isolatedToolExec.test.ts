// The execute back-bridge: a plugin tool's execute runs inside the worker
// process — model-controlled input never enters plugin code on the host.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { IsolatedPluginRuntime } from "../src/isolatedRuntime.js";
import { isolatedWorkerSandboxAvailable } from "./isolatedSandbox.js";

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const c of cleanups) c();
});

describe.skipIf(!isolatedWorkerSandboxAvailable)("isolated tool execution", () => {
  it("plugin tool execute runs in the worker process", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-isotool-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const modPath = join(dir, "rt.mjs");
    writeFileSync(
      modPath,
      `export default {
        name: "tooler",
        create: (deps) => {
          deps.toolkit.registerTool({
            name: "whoami",
            description: "pid evidence",
            parameters: { type: "object", properties: {} },
            async execute() {
              return { content: "pid:" + process.pid };
            },
          });
          return {
            name: "tooler",
            state: () => "idle",
            cancel: () => {},
            prompt: async () => ({ events: [], stopReason: "end_turn" }),
          };
        },
      };\n`,
    );

    let registeredExecute: ((input: unknown) => Promise<unknown>) | null = null;
    const runtime = new IsolatedPluginRuntime("tooler", modPath, {
      runDefault: async () => ({ events: [] }),
      runTool: async () => ({ content: "", isError: false }),
      registerTool: (_def, execute) => {
        registeredExecute = execute;
      },
    });
    // Trigger load+registration, then invoke the bridged execute.
    await runtime.prompt({ text: "x" }, { cwd: dir } as never);
    // Registration races the prompt round-trip — drain the worker.
    for (let i = 0; i < 40 && !registeredExecute; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(registeredExecute).not.toBeNull();
    const out = (await registeredExecute!({})) as { content: string };
    const pid = Number(out.content.split(":")[1]);
    expect(pid).toBeTypeOf("number");
    expect(pid).not.toBe(process.pid);
    runtime.dispose();
  }, 30_000);
});

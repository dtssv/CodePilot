// Transform + sink bridges: plugin-installed callbacks execute inside the
// worker when the host pipeline invokes them.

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

describe.skipIf(!isolatedWorkerSandboxAvailable)("transform and sink bridges", () => {
  it("host-invoked transform executes in the worker and reshapes the view", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-isotf-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const modPath = join(dir, "rt.mjs");
    writeFileSync(
      modPath,
      `export default {
        name: "tfm",
        create: (deps) => {
          deps.toolkit.setContextTransform((view) => [
            ...view,
            { role: "system", content: "injected-by-worker-pid-" + process.pid },
          ]);
          deps.toolkit.registerEventSink({
            write: (line) => { globalThis.__sinkSeen = (globalThis.__sinkSeen ?? 0) + 1; },
          });
          return {
            name: "tfm",
            state: () => "idle",
            cancel: () => {},
            prompt: async () => ({ events: [], stopReason: "end_turn" }),
          };
        },
      };\n`,
    );

    let transform: ((view: unknown) => Promise<unknown>) | null = null;
    let sink: { write: (line: unknown) => void } | null = null;
    const runtime = new IsolatedPluginRuntime("tfm", modPath, {
      runDefault: async () => ({ events: [] }),
      runTool: async () => ({ content: "" }),
      registerTool: () => {},
      setContextTransform: (t) => {
        transform = t;
      },
      registerEventSink: (s) => {
        sink = s;
      },
    });

    await runtime.prompt({ text: "x" }, { cwd: dir } as never);
    for (let i = 0; i < 40 && !transform; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(transform).not.toBeNull();

    const out = (await transform!([{ role: "user", content: "orig" }])) as Array<{ content: string }>;
    expect(out).toHaveLength(2);
    expect(out[0].content).toBe("orig");
    // Evidence the transform ran in the worker, not here.
    const pidPart = Number(out[1].content.split("worker-pid-")[1]);
    expect(pidPart).toBeTypeOf("number");
    expect(pidPart).not.toBe(process.pid);

    expect(sink).not.toBeNull();
    sink!.write({ type: "test", n: 1 });
    runtime.dispose();
  }, 30_000);
});

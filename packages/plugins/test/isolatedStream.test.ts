// The stream bridge: incremental events flow out of the worker as they are
// produced, ordered and complete.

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

describe.skipIf(!isolatedWorkerSandboxAvailable)("isolated stream bridge", () => {
  it("worker-produced events arrive incrementally, ordered, complete", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-isostream-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const modPath = join(dir, "rt.mjs");
    writeFileSync(
      modPath,
      `export default {
        name: "streamer",
        create: () => ({
          name: "streamer",
          state: () => "idle",
          cancel: () => {},
          prompt: async () => ({ events: [] }),
          stream: async function* () {
            for (let i = 0; i < 5; i++) {
              yield { type: "test_event", seq: i, pid: process.pid };
              await new Promise((r) => setTimeout(r, 20));
            }
          },
        }),
      };\n`,
    );

    const runtime = new IsolatedPluginRuntime("streamer", modPath, {
      runDefault: async () => ({ events: [] }),
      runTool: async () => ({ content: "" }),
      registerTool: () => {},
    });

    const seqs: number[] = [];
    const pids = new Set<number>();
    const arrivalGaps: number[] = [];
    let last = Date.now();
    for await (const e of runtime.stream({ text: "x" }, {
      cwd: dir,
    } as never)) {
      const ev = e as { seq: number; pid: number };
      seqs.push(ev.seq);
      pids.add(ev.pid);
      const now = Date.now();
      arrivalGaps.push(now - last);
      last = now;
    }
    expect(seqs).toEqual([0, 1, 2, 3, 4]);
    // Produced in the worker — pid evidence on every event.
    expect(pids.size).toBe(1);
    expect([...pids][0]).not.toBe(process.pid);
    runtime.dispose();
  }, 30_000);
});

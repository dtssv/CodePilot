// Worker-side redactToolOutput applies the real host patterns — not an
// identity passthrough.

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

describe.skipIf(!isolatedWorkerSandboxAvailable)("worker-side redaction", () => {
  it("credentials are redacted inside the worker with host patterns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-isoredact-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const modPath = join(dir, "rt.mjs");
    writeFileSync(
      modPath,
      `export default {
        name: "redacter",
        create: (deps) => ({
          name: "redacter",
          state: () => "idle",
          cancel: () => {},
          prompt: async () => {
            const out = deps.toolkit.redactToolOutput("token is sk-ant-abcdefghijklmnopqrstuvwxyz end");
            return { events: [], stopReason: "end_turn", redacted: out };
          },
        }),
      };\n`,
    );
    const runtime = new IsolatedPluginRuntime("redacter", modPath, {
      runDefault: async () => ({ events: [] }),
      runTool: async () => ({ content: "" }),
      registerTool: () => {},
    });
    const result = (await runtime.prompt({ text: "x" }, {
      cwd: dir,
    } as never)) as { redacted?: string };
    expect(result.redacted).toContain("[REDACTED:anthropic-key]");
    expect(result.redacted).not.toContain("sk-ant-");
    runtime.dispose();
  }, 30_000);
});

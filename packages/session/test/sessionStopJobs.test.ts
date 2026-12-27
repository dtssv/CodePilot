import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bashTool } from "../src/tools/index.js";
import { getJob } from "@codepilot/tools/bashJobs.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { createSession } from "../src/session.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

describe("session Stop cancels owned background jobs", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cp-stop-jobs-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("kills a running session-owned job and returns idle", async () => {
    const session = await createSession({
      cwd: dir,
      provider: {
        name: "mock",
        defaultModel: "mock",
        smallModel: "mock",
        maxRetries: 0,
        async *stream() {
          yield { kind: "done", finishReason: "stop" };
        },
      } as never,
    });
    try {
      const ctx: ToolContext = {
        cwd: dir,
        sessionId: session.id,
        artifact: async () => "art_x",
        readArtifact: async () => "",
        sandbox: resolveSandbox({ mode: "off" }, dir),
      };
      const start = await bashTool.execute({ command: "sleep 30", run_in_background: true }, ctx);
      const id = start.content.match(/job_[a-f0-9]{8}/)?.[0];
      expect(id).toBeTruthy();
      expect((await getJob(dir, id!))?.meta.status).toBe("running");
      session.lifecycle.cancel();
      await session.lifecycle.waitUntilIdle();
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && (await getJob(dir, id!))?.meta.status === "running") {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect((await getJob(dir, id!))?.meta.status).toBe("killed");
    } finally {
      await session.lifecycle.dispose().catch(() => undefined);
    }
  }, 15_000);
});

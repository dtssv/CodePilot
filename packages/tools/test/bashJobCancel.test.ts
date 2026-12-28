import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getJob, killJobsOwnedBy, spawnBackgroundJob } from "@codepilot/tools/bashJobs.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function tmpCwd(): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-jobcancel-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("background job cancel tree", () => {
  // Node's own binary + -e is a portable long-lived process; /bin/sh and
  // `sleep` are not available on Windows runners.
  const sleepJob = {
    command: "setTimeout(() => {}, 30_000)",
    shell: process.execPath,
    shellArgs: ["-e"],
  };

  it("stops a session-owned job when the turn signal aborts", async () => {
    const cwd = tmpCwd();
    const controller = new AbortController();
    const job = await spawnBackgroundJob({
      ...sleepJob,
      cwd,
      ownerSessionId: "sess_a",
      signal: controller.signal,
      sandboxed: false,
      sandboxBackend: "off",
    });
    expect((await getJob(cwd, job.meta.id))?.meta.status).toBe("running");
    controller.abort();
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline && (await getJob(cwd, job.meta.id))?.meta.status === "running") {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect((await getJob(cwd, job.meta.id))?.meta.status).toBe("killed");
    if (job.meta.pid) {
      const goneBy = Date.now() + 4_000;
      let alive = true;
      while (Date.now() < goneBy) {
        try {
          process.kill(job.meta.pid, 0);
          await new Promise((r) => setTimeout(r, 50));
        } catch {
          alive = false;
          break;
        }
      }
      expect(alive).toBe(false);
    }
  });

  it("kills only jobs owned by the cancelled session", async () => {
    const cwd = tmpCwd();
    const mine = await spawnBackgroundJob({
      ...sleepJob,
      cwd,
      ownerSessionId: "sess_a",
      sandboxed: false,
      sandboxBackend: "off",
    });
    const other = await spawnBackgroundJob({
      ...sleepJob,
      cwd,
      ownerSessionId: "sess_b",
      sandboxed: false,
      sandboxBackend: "off",
    });
    expect(await killJobsOwnedBy(cwd, "sess_a")).toBe(1);
    expect((await getJob(cwd, mine.meta.id))?.meta.status).toBe("killed");
    expect((await getJob(cwd, other.meta.id))?.meta.status).toBe("running");
    await killJobsOwnedBy(cwd, "sess_b");
  });
});

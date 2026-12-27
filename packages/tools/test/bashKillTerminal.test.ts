// bash_kill terminal-state path: killing an already-finished job is an
// idempotent no-op carrying the exit code and a log tail — the caller must
// not need a second bash_output round-trip to learn what happened.

import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { bashKillTool } from "@codepilot/tools/bashKill.js";
import { jobsDir } from "@codepilot/tools/bashJobs.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function fixtureJob(cwd: string, meta: Record<string, unknown>, log = ""): void {
  mkdirSync(jobsDir(cwd), { recursive: true });
  writeFileSync(join(jobsDir(cwd), `${meta.id}.json`), JSON.stringify(meta));
  if (log) writeFileSync(join(jobsDir(cwd), `${meta.id}.log`), log);
}

function tmpCwd(): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-bashkill-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ctx(cwd: string, sessionId = "sess_1") {
  return { cwd, sessionId } as never;
}

describe("bashKillTool terminal paths", () => {
  it("unknown job id surfaces the unknown-job description as an error", async () => {
    const cwd = tmpCwd();
    mkdirSync(jobsDir(cwd), { recursive: true });
    const out = await bashKillTool.execute({ job_id: "job_missing" }, ctx(cwd));
    expect(out.isError).toBe(true);
    expect(out.content).toContain("job_missing");
  });

  it("a finished job kill is an idempotent no-op carrying exit code and log tail", async () => {
    const cwd = tmpCwd();
    fixtureJob(
      cwd,
      {
        id: "job_done",
        command: "echo hi",
        cwd,
        status: "exited",
        exitCode: 3,
        ownerSessionId: "sess_1",
      },
      "line one\nline two\n",
    );
    const out = await bashKillTool.execute({ job_id: "job_done" }, ctx(cwd));
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain("already exited");
    expect(out.content).toContain("exit code 3");
    expect(out.content).toContain("line two");
  });

  it("a finished job without an exit code omits the parenthetical", async () => {
    const cwd = tmpCwd();
    fixtureJob(cwd, {
      id: "job_done2",
      command: "echo hi",
      cwd,
      status: "exited",
      ownerSessionId: "sess_1",
    });
    const out = await bashKillTool.execute({ job_id: "job_done2" }, ctx(cwd));
    expect(out.content).toContain("already exited");
    expect(out.content).not.toContain("exit code");
  });

  it("cross-owner kill is refused before any signal is sent", async () => {
    const cwd = tmpCwd();
    fixtureJob(cwd, {
      id: "job_foreign",
      command: "sleep 99",
      cwd,
      status: "running",
      ownerSessionId: "sess_other",
    });
    const out = await bashKillTool.execute({ job_id: "job_foreign" }, ctx(cwd));
    expect(out.isError).toBe(true);
    expect(out.content).toContain("different agent");
  });
});

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "@codepilot/session/session.js";
import { clearSessionInbox } from "@codepilot/session/sessionInbox.js";
import { SESSIONS_DIR, sessionPath } from "@codepilot/session/sessionUtils.js";
import { mergeLiveBackgroundSubagentJobs, projectBackgroundSubagentJobs } from "@codepilot/subagent/backgroundJobs.js";
import { afterEach, describe, expect, it } from "vitest";
import type { Event } from "../src/types.js";

function bg(partial: {
  sessionId: string;
  state?: "running" | "ok" | "failed" | "interrupted";
  ts: number;
  objective?: string;
  runSeq?: number;
  summary?: string;
  steps?: number;
}): Event {
  return {
    type: "subagent",
    parentToolCallId: "task_1",
    index: 0,
    objective: partial.objective ?? "inspect the repo",
    sessionId: partial.sessionId,
    runSeq: partial.runSeq ?? 1,
    background: true,
    ...(partial.state ? { state: partial.state } : {}),
    ...(partial.summary ? { summary: partial.summary } : {}),
    ...(partial.steps !== undefined ? { steps: partial.steps } : {}),
    ts: partial.ts,
  };
}

describe("background sub-agent job projection", () => {
  it("folds lifecycle rows into one durable job with terminal metadata", () => {
    const jobs = projectBackgroundSubagentJobs([
      bg({ sessionId: "sub_a", state: "running", ts: 100 }),
      bg({
        sessionId: "sub_a",
        state: "ok",
        ts: 180,
        summary: "done",
        steps: 4,
      }),
    ]);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      sessionId: "sub_a",
      parentToolCallId: "task_1",
      objective: "inspect the repo",
      status: "ok",
      startedAt: 100,
      updatedAt: 180,
      finishedAt: 180,
      summary: "done",
      steps: 4,
      live: false,
    });
  });

  it("uses structured completion notices as terminal evidence when the lifecycle terminal row is missing", () => {
    const jobs = projectBackgroundSubagentJobs([
      bg({ sessionId: "sub_a", state: "running", ts: 100 }),
      {
        type: "system_notice",
        id: "bg_1_sub_a_180",
        kind: "background_subagent_completion",
        text: "[background sub-agent sub_a finished] objective: inspect",
        subagentSessionId: "sub_a",
        subagentRunSeq: 1,
        subagentStatus: "ok",
        ts: 180,
      },
    ]);
    expect(jobs[0]?.status).toBe("ok");
    expect(jobs[0]?.finishedAt).toBe(180);
  });

  it("ignores a completion notice from an older run after a newer run started", () => {
    const jobs = projectBackgroundSubagentJobs([
      bg({ sessionId: "sub_reused", state: "running", ts: 100, runSeq: 1 }),
      bg({ sessionId: "sub_reused", state: "running", ts: 200, runSeq: 2, objective: "newer objective" }),
      {
        type: "system_notice",
        id: "bg_1_sub_reused_180",
        kind: "background_subagent_completion",
        text: "[background sub-agent sub_reused finished] objective: old",
        subagentSessionId: "sub_reused",
        subagentRunSeq: 1,
        subagentStatus: "ok",
        ts: 180,
      },
    ]);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      sessionId: "sub_reused",
      status: "running",
      runSeq: 2,
      objective: "newer objective",
    });
    expect(jobs[0]?.finishedAt).toBeUndefined();
  });

  it("applies a completion notice whose sequence matches the current run", () => {
    const jobs = projectBackgroundSubagentJobs([
      bg({ sessionId: "sub_match", state: "running", ts: 100, runSeq: 2 }),
      {
        type: "system_notice",
        id: "bg_2_sub_match_220",
        kind: "background_subagent_completion",
        text: "[background sub-agent sub_match finished] objective: current",
        subagentSessionId: "sub_match",
        subagentRunSeq: 2,
        subagentStatus: "failed",
        ts: 220,
      },
    ]);
    expect(jobs[0]).toMatchObject({
      sessionId: "sub_match",
      status: "failed",
      runSeq: 2,
      finishedAt: 220,
    });
  });

  it("merges live registry state over the durable projection", () => {
    const merged = mergeLiveBackgroundSubagentJobs(projectBackgroundSubagentJobs([bg({ sessionId: "sub_a", state: "ok", ts: 100, summary: "old" })]), [
      {
        sessionId: "sub_b",
        objective: "new job",
        startedAt: 200,
        status: "running",
        runSeq: 2,
      },
    ]);
    expect(merged.map((j) => j.sessionId)).toEqual(["sub_a", "sub_b"]);
    expect(merged[1]).toMatchObject({
      status: "running",
      live: true,
      objective: "new job",
    });
  });
});

describe("background sub-agent reload reconciliation", () => {
  let dir = "";
  let session: Session | undefined;
  const ids: string[] = [];

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    session = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    for (const id of ids.splice(0)) {
      await clearSessionInbox(id).catch(() => undefined);
      for (const suffix of ["jsonl", "title", "cwd", "state", "history.md"]) {
        const path = join(SESSIONS_DIR, `${id}.${suffix}`);
        if (existsSync(path)) rmSync(path, { force: true });
      }
    }
  });

  function seed(id: string, events: Event[]): void {
    mkdirSync(SESSIONS_DIR, { recursive: true });
    writeFileSync(sessionPath(id), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf-8");
  }

  function persisted(id: string): Event[] {
    return readFileSync(sessionPath(id), "utf-8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Event);
  }

  async function open(id: string): Promise<Session> {
    dir = mkdtempSync(join(tmpdir(), "bg-job-center-"));
    session = new Session(id, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock",
        apiKey: "x",
        baseURL: "http://127.0.0.1:9/v1",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoMemoryEnabled: false,
        stopVerify: "off",
      },
      model: "mock",
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    return session;
  }

  it("seals a persisted running background job as interrupted after reload", async () => {
    const id = `bgstale_${randomUUID().slice(0, 8)}`;
    ids.push(id);
    seed(id, [bg({ sessionId: "sub_dead", state: "running", ts: 100 })]);
    const s = await open(id);
    const jobs = await s.subagents.listBackgroundSubagents();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      sessionId: "sub_dead",
      status: "interrupted",
      live: false,
    });
    const terminal = persisted(id).filter((e) => e.type === "subagent" && e.sessionId === "sub_dead" && e.state === "interrupted");
    expect(terminal).toHaveLength(1);
  });

  it("does not seal a running lifecycle row when durable completion evidence already exists", async () => {
    const id = `bgdone_${randomUUID().slice(0, 8)}`;
    ids.push(id);
    seed(id, [
      bg({ sessionId: "sub_done", state: "running", ts: 100 }),
      {
        type: "system_notice",
        id: "bg_1_sub_done_150",
        kind: "background_subagent_completion",
        text: "[background sub-agent sub_done finished] objective: inspect",
        subagentSessionId: "sub_done",
        subagentRunSeq: 1,
        subagentStatus: "ok",
        ts: 150,
      },
    ]);
    const s = await open(id);
    expect((await s.subagents.listBackgroundSubagents())[0]?.status).toBe("ok");
    const terminal = persisted(id).filter((e) => e.type === "subagent" && e.sessionId === "sub_done" && e.state === "interrupted");
    expect(terminal).toHaveLength(0);
  });
});

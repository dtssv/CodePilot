import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SESSIONS_DIR } from "@codepilot/core";
import { handleSessionSubagentList, handleSessionSubagentWait } from "../src/server/handlers/session.js";
import type { ServerContext } from "../src/server/context.js";

function writeSession(id: string, events: unknown[]): void {
  mkdirSync(SESSIONS_DIR, { recursive: true });
  writeFileSync(join(SESSIONS_DIR, `${id}.jsonl`), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf-8");
}

function bg(state: "running" | "ok", ts: number): unknown {
  return {
    type: "subagent",
    parentToolCallId: "task_1",
    index: 0,
    objective: "inspect the repo",
    sessionId: "sub_cold",
    runSeq: 1,
    background: true,
    state,
    ts,
  };
}

describe("session/subagents cold sessions", () => {
  const id = `cold_subagents_${Date.now()}`;

  afterEach(() => {
    for (const suffix of ["jsonl", "title", "cwd", "state", "history.md"]) {
      const path = join(SESSIONS_DIR, `${id}.${suffix}`);
      if (existsSync(path)) rmSync(path, { force: true });
    }
  });

  it("lists jobs from authoritative JSONL without resuming the session", async () => {
    writeSession(id, [bg("running", 100), { ...bg("ok", 180), summary: "done", steps: 3 }]);
    const ctx = {
      initialized: true,
      sessions: new Map(),
    } as unknown as ServerContext;
    const res = await handleSessionSubagentList(ctx, { sessionId: id });
    expect(res.jobs).toHaveLength(1);
    expect(res.jobs[0]).toMatchObject({
      sessionId: "sub_cold",
      objective: "inspect the repo",
      status: "ok",
      summary: "done",
      steps: 3,
      live: false,
    });
  });

  it("wait rejects a cold job still projected as running instead of hanging", async () => {
    writeSession(id, [bg("running", 100)]);
    const ctx = {
      initialized: true,
      sessions: new Map(),
    } as unknown as ServerContext;
    await expect(
      handleSessionSubagentWait(ctx, {
        sessionId: id,
        subagentSessionId: "sub_cold",
      }),
    ).rejects.toThrow("not live in this process");
  });

  it("wait resolves a terminal cold job without taking the writer lease", async () => {
    writeSession(id, [bg("running", 100), { ...bg("ok", 180), summary: "done", steps: 3 }]);
    const ctx = {
      initialized: true,
      sessions: new Map(),
    } as unknown as ServerContext;
    const res = await handleSessionSubagentWait(ctx, {
      sessionId: id,
      subagentSessionId: "sub_cold",
    });
    expect(res.job?.status).toBe("ok");
    expect(res.job?.summary).toBe("done");
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatProvider, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { compactTranscriptToProviderMessages } from "@codepilot/agentloop/agentMessages.js";
import { registryFor } from "@codepilot/tools/bashJobs.js";
import { createSession, getSessionsDir } from "@codepilot/session/session.js";
import type { Event } from "../src/types.js";

let workDir: string;
beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "cp-activework-"));
});
afterEach(() => {
  registryFor(workDir).jobs.clear();
  rmSync(workDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const SUMMARY_TEXT =
  "## Goals\n- continue the task\n\n## Concepts\n- (none)\n\n## Key files\n- (none)\n\n## Errors\n- (none)\n\n## Done\n- (none)\n\n## Pending\n- (none)\n\n## Current\n- (none)\n\n## Up next\n- (none)\n\n## Critical\n- (none)";

function summaryProvider(): ChatProvider {
  return {
    name: "mock",
    defaultModel: "m",
    smallModel: "m",
    async *stream() {
      yield {
        kind: "text_delta",
        messageId: "s",
        text: SUMMARY_TEXT,
      } as StreamEvent;
      yield { kind: "done", finishReason: "stop" } as StreamEvent;
    },
  } as ChatProvider;
}

function seedHistory(id: string): void {
  const lines: string[] = [];
  for (let i = 0; i < 30; i++) {
    lines.push(
      JSON.stringify({
        type: "message",
        id: `u${i}`,
        role: "user",
        content: [{ type: "text", text: `turn ${i} ${"word ".repeat(50)}` }],
      }),
    );
    lines.push(
      JSON.stringify({
        type: "message",
        id: `a${i}`,
        role: "assistant",
        content: [{ type: "text", text: `answer ${i} ${"word ".repeat(50)}` }],
      }),
    );
  }
  const dir = getSessionsDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.jsonl`), `${lines.join("\n")}\n`, "utf-8");
}

describe("compaction active-work checkpoint", () => {
  it("carries running bash jobs and subagents on the boundary and into the provider view", async () => {
    const id = "activework-force";
    seedHistory(id);
    const session = await createSession({
      cwd: workDir,
      sessionId: id,
      provider: summaryProvider(),
      config: {
        model: "mock",
        smallModel: "mock",
        maxTokens: 256,
        contextWindow: 400,
        compactionThreshold: 0.5,
        autoCompactMaxConsecutiveFailures: 99,
        maxRetries: 1,
      },
    });
    const internal = session as unknown as {
      id: string;
      events: Event[];
      maybeCompact(o?: { force?: boolean }): Promise<void>;
      backgroundSubagents: {
        register(args: { sessionId: string; objective: string; runSeq: number; controller: AbortController; done: Promise<never> }): void;
        interruptAll(): void;
      };
    };

    const jobMeta = {
      id: "job_active",
      command: "npm run dev -- --token sk-1234567890abcdef1234567890abcdef",
      displayCommand: "npm run dev -- --token sk-1234567890abcdef1234567890abcdef",
      cwd: workDir,
      ownerSessionId: internal.id,
      startedAt: new Date().toISOString(),
      status: "running",
      sandboxed: false,
      sandboxBackend: "none",
    };
    registryFor(workDir).jobs.set("job_active", {
      meta: jobMeta,
      logPath: join(workDir, "job_active.log"),
      metaPath: join(workDir, "job_active.json"),
    } as never);
    registryFor(workDir).jobs.set("job_other_session", {
      meta: {
        ...jobMeta,
        id: "job_other_session",
        ownerSessionId: "other-session",
      },
      logPath: join(workDir, "other.log"),
      metaPath: join(workDir, "other.json"),
    } as never);
    registryFor(workDir).jobs.set("job_done", {
      meta: { ...jobMeta, id: "job_done", status: "exited" },
      logPath: join(workDir, "done.log"),
      metaPath: join(workDir, "done.json"),
    } as never);
    registryFor(workDir).jobs.set("job_owned_by_finished_subagent", {
      meta: {
        ...jobMeta,
        id: "job_owned_by_finished_subagent",
        ownerSessionId: "sub_done",
      },
      logPath: join(workDir, "owned.log"),
      metaPath: join(workDir, "owned.json"),
    } as never);

    internal.backgroundSubagents.register({
      sessionId: "sub_active",
      objective: "watch the test suite",
      runSeq: 7,
      controller: new AbortController(),
      done: new Promise<never>(() => undefined),
    });
    internal.backgroundSubagents.register({
      sessionId: "sub_done",
      objective: "already finished",
      runSeq: 8,
      controller: new AbortController(),
      done: Promise.resolve({
        conclusion: "done",
        steps: 1,
        ok: true,
      } as never),
    });
    internal.backgroundSubagents.interruptAll();
    // interruptAll is terminal evidence for the first registration too, so
    // replace it with a still-running entry after proving terminal rows exist.
    internal.backgroundSubagents.register({
      sessionId: "sub_running",
      objective: "deploy preview with TOKEN=sk-1234567890abcdef1234567890abcdef",
      runSeq: 9,
      controller: new AbortController(),
      done: new Promise<never>(() => undefined),
    });

    try {
      await internal.maybeCompact({ force: true });
    } finally {
      internal.backgroundSubagents.interruptAll();
    }

    const boundary = internal.events.find((e) => e.type === "compaction") as
      | (Extract<Event, { type: "compaction" }> & {
          activeWork?: {
            backgroundJobs?: Array<{
              id: string;
              command: string;
              ownerSessionId?: string;
            }>;
            subagents?: Array<{
              sessionId: string;
              objective: string;
              runSeq?: number;
            }>;
          };
        })
      | undefined;
    expect(boundary).toBeDefined();
    expect(boundary?.activeWork?.backgroundJobs).toEqual([
      expect.objectContaining({
        id: "job_active",
        ownerSessionId: internal.id,
        status: "running",
      }),
      expect.objectContaining({
        id: "job_owned_by_finished_subagent",
        ownerSessionId: "sub_done",
        status: "running",
      }),
    ]);
    expect(boundary?.activeWork?.backgroundJobs?.[0]?.command).toContain("npm run dev");
    expect(boundary?.activeWork?.backgroundJobs?.[0]?.command).not.toContain("sk-1234567890abcdef");
    expect(boundary?.activeWork?.subagents).toEqual([
      expect.objectContaining({
        sessionId: "sub_running",
        runSeq: 9,
        status: "running",
      }),
    ]);
    expect(boundary?.activeWork?.subagents?.[0]?.objective).toContain("deploy preview");
    expect(boundary?.activeWork?.subagents?.[0]?.objective).not.toContain("sk-1234567890abcdef");

    const wireText = JSON.stringify(compactTranscriptToProviderMessages(internal.events, ""));
    expect(wireText).toContain("Active side-effect owners");
    expect(wireText).toContain("job_active");
    expect(wireText).toContain("sub_running");
    expect(wireText).not.toContain("job_other_session");
    expect(wireText).toContain("job_owned_by_finished_subagent");
    expect(wireText).not.toContain("job_done");
    // Terminal subagents are not listed as subagent work, though their id may
    // remain visible as the owner of a shell job that is still running.
    expect(wireText).not.toContain("subagent sub_done");
  });
});

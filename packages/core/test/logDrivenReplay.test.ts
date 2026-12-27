// Log-driven replay acceptance: a run's persisted event sequence carries
// enough information to reproduce the run without an API key. Each fixture
// runs a master scenario once, derives the per-call script from the emitted
// events, replays the derived script through a fresh run, and compares the
// two normalized event sequences — any loop behavior the transcript cannot
// reconstruct shows up as a diff.

import { describe, expect, it } from "vitest";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { runAgent } from "@codepilot/agentloop/agent.js";
import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import type { Event } from "../src/types.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { applyReplayOverrides, deriveReplayScript, type ReplayScript } from "@codepilot/agentloop/replayScript.js";
import { ScriptedReplayProvider } from "@codepilot/agentloop/scriptedReplayProvider.js";
import { normalizeTranscript } from "./helpers/goldenReplay.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface RunHarness {
  events: Event[];
  resultEvents: readonly Event[];
  cleanup: () => void;
}

async function runOnce(
  script: ReplayScript,
  opts: {
    /** Abort the run when a tool call with this exact `x` input starts. */
    abortOnToolInput?: string;
    compactAtTurnBoundary?: boolean;
  } = {},
): Promise<RunHarness> {
  const cwd = mkdtempSync(join(tmpdir(), "replay-fixture-"));
  const events: Event[] = [];
  const provider = new ScriptedReplayProvider(script);
  const ac = new AbortController();
  const tools = new ToolRegistry();
  let toolStartedResolve: () => void = () => undefined;
  const toolStarted = new Promise<void>((r) => {
    toolStartedResolve = r;
  });
  tools.register({
    name: "append_log",
    description: "mock non-idempotent side-effect tool",
    inputSchema: z.object({ x: z.string() }),
    permission: "read" as const, // 读系保早启路径——abort 门控于工具启动，写工具现已永不早启
    async execute(input: { x: string }) {
      if (opts.abortOnToolInput === undefined || input.x === opts.abortOnToolInput) {
        toolStartedResolve();
      }
      // Long enough that the abort always lands mid-execution; the result
      // shape is then the outcome-unknown seal, deterministically.
      await sleep(400);
      return { content: `appended:${input.x}` };
    },
  });
  const artifacts = new ArtifactStore(join(cwd, ".codepilot", "artifacts"));
  const permissions = new PermissionEngine({ permissionMode: "auto-edit" });

  let compactCalls = 0;
  const deps: AgentDeps = {
    provider,
    tools,
    artifacts,
    permissions,
    redactText: redactSecrets,
    config: {
      provider: "anthropic",
      autoCompact: true,
      ...(opts.compactAtTurnBoundary ? { contextWindow: 200 } : {}),
    },
    cwd,
    maxTurns: 8,
    signal: ac.signal,
    onEvent: (e) => {
      events.push(e);
    },
    ...(opts.compactAtTurnBoundary
      ? {
          compactNow: async () => {
            compactCalls++;
            if (compactCalls !== 2) return null;
            // Compact everything before the last user message into a summary
            // row — the transition machinery is what matters, not the text.
            const prior = events.filter((e) => e.type === "message" || e.type === "tool_call" || e.type === "tool_result");
            return [
              {
                type: "message",
                id: "compaction_summary",
                role: "user",
                content: [{ type: "text", text: `[compacted ${prior.length} events]` }],
              } as Event,
            ];
          },
        }
      : {}),
  };

  const runPromise = runAgent({ history: [], userText: "go" }, deps);
  if (opts.abortOnToolInput !== undefined) {
    await toolStarted;
    ac.abort();
  }
  const result = await runPromise;
  return {
    events,
    resultEvents: result.events,
    cleanup: () => rmSync(cwd, { recursive: true, force: true }),
  };
}

async function deriveAndReplay(
  master: Event[],
  opts: Parameters<typeof runOnce>[1],
): Promise<{
  derived: ReplayScript;
  replayed: Event[];
  replayedResult: readonly Event[];
}> {
  const derived = deriveReplayScript(master);
  const run = await runOnce(derived, opts);
  return { derived, replayed: run.events, replayedResult: run.resultEvents };
}

function comparable(events: readonly Event[]): unknown {
  // `activity` phases carry only wall-clock noise; every other event type is
  // part of the reproducible sequence.
  return normalizeTranscript(
    events.filter((e) => e.type !== "status" && e.type !== "activity"),
    "",
  );
}

describe("log-driven replay: derived scripts reproduce the run keylessly", () => {
  it("attempt failure: throw entry replays the regenerate path", async () => {
    const master = await runOnce({
      version: 1,
      entries: [
        {
          kind: "throw",
          chunks: [],
          error: "replay of a transient provider failure",
          failureKind: "transient",
        },
        {
          kind: "chunks",
          chunks: [{ kind: "text", text: "recovered answer" }],
          finishReason: "stop",
        },
      ],
    });
    try {
      expect(master.events.some((e) => e.type === "attempt" && e.outcome === "retry")).toBe(true);
      const { derived, replayed } = await deriveAndReplay(master.events, {});
      expect(derived.entries[0]!.kind).toBe("throw");
      expect(derived.entries[1]!.kind).toBe("chunks");
      expect(comparable(replayed)).toEqual(comparable(master.events));
    } finally {
      master.cleanup();
    }
  }, 20_000);

  it("tool cancel mid-flight: hang entry replays the abort path", async () => {
    const master = await runOnce(
      {
        version: 1,
        entries: [
          {
            kind: "hang",
            chunks: [
              {
                kind: "tool_call",
                id: "tc_fixture_cancel",
                name: "append_log",
                input: { x: "A" },
              },
            ],
          },
        ],
      },
      { abortOnToolInput: "A" },
    );
    try {
      const { derived, replayed } = await deriveAndReplay(master.events, {
        abortOnToolInput: "A",
      });
      expect(derived.entries.some((e) => e.kind === "hang")).toBe(true);
      expect(comparable(replayed)).toEqual(comparable(master.events));
    } finally {
      master.cleanup();
    }
  }, 20_000);

  it("compaction then crash mid-turn: derivation crosses the compaction boundary", async () => {
    const master = await runOnce(
      {
        version: 1,
        entries: [
          {
            kind: "chunks",
            chunks: [
              {
                kind: "tool_call",
                id: "tc_fixture_compact",
                name: "append_log",
                input: { x: "B" },
              },
            ],
            finishReason: "tool_use",
          },
          {
            kind: "hang",
            chunks: [
              {
                kind: "tool_call",
                id: "tc_fixture_crash",
                name: "append_log",
                input: { x: "C" },
              },
            ],
          },
        ],
      },
      { compactAtTurnBoundary: true, abortOnToolInput: "C" },
    );
    try {
      const { derived, replayed, replayedResult } = await deriveAndReplay(master.events, {
        compactAtTurnBoundary: true,
        abortOnToolInput: "C",
      });
      expect(derived.entries.some((e) => e.kind === "hang")).toBe(true);
      expect(comparable(replayed)).toEqual(comparable(master.events));
      // The run-output record (eviction + produced) composes identically:
      // mid-turn compaction folded turn output away in both runs.
      expect(comparable(replayedResult)).toEqual(comparable(master.resultEvents));
    } finally {
      master.cleanup();
    }
  }, 20_000);
});

describe("replay sidecar overrides", () => {
  it("override entries replace derived entries wholesale by index", () => {
    const derived: ReplayScript = {
      version: 1,
      entries: [
        {
          kind: "chunks",
          chunks: [{ kind: "text", text: "hi" }],
          finishReason: "stop",
        },
        { kind: "throw", chunks: [], error: "x" },
      ],
    };
    const merged = applyReplayOverrides(derived, {
      overrides: {
        1: { kind: "hang", chunks: [{ kind: "text", text: "partial" }] },
      },
    });
    expect(merged.entries[0]).toEqual(derived.entries[0]);
    expect(merged.entries[1]).toEqual({
      kind: "hang",
      chunks: [{ kind: "text", text: "partial" }],
    });
    // Derivation output is not mutated.
    expect(derived.entries[1]!.kind).toBe("throw");
  });

  it("derivation ignores compaction control rows and non-assistant noise", () => {
    const events = [
      {
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "go" }],
      },
      { type: "compaction", summary: "folded" },
      { type: "checkpoint", ref: "x" },
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: "answer" }],
      },
    ] as never as Event[];
    const script = deriveReplayScript(events);
    expect(script.entries).toEqual([
      {
        kind: "chunks",
        chunks: [{ kind: "text", text: "answer" }],
        finishReason: "stop",
      },
    ]);
  });
});

// Session cost/token budget fuse: the loop checks the cumulative ledger at
// every turn boundary and ends with a persisted budget_exceeded audit frame
// plus a recoverable error — never a silent truncation. Token counting is
// provider-independent (every stream reports usage); cost enforcement depends
// on the provider reporting costUSD.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { Session } from "../src/session/session.js";
import { sessionPath } from "../src/session/session-utils.js";
import { projectStateRoot } from "@codepilot/paths/projectState.js";
import {
  readPersistedEvents,
  toolCallTurn,
  ScriptedChatProvider,
} from "./helpers/sessionTestkit.js";
import type { StreamEvent } from "../src/types.js";

let dir = "";
let session: Session | undefined;

afterEach(async () => {
  await session?.lifecycle.dispose().catch(() => undefined);
  session = undefined;
  if (dir) {
    rmSync(projectStateRoot(dir), { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
    dir = "";
  }
});

function usageTurn(input: number, output: number, costUSD?: number): StreamEvent[] {
  return [
    {
      kind: "usage",
      usage: {
        input,
        output,
        cacheRead: 0,
        cacheWrite: 0,
        ...(costUSD !== undefined ? { costUSD } : {}),
      },
    } as StreamEvent,
    { kind: "text_delta", messageId: "m_u", text: "working" },
    { kind: "done", finishReason: "stop" },
  ];
}

// A turn that ends in tool_use so the loop continues — the fuse is what stops
// it, not the script running out.
function burningToolTurn(id: string, input: number, output: number, costUSD?: number): StreamEvent[] {
  return [
    {
      kind: "usage",
      usage: { input, output, cacheRead: 0, cacheWrite: 0, ...(costUSD !== undefined ? { costUSD } : {}) },
    } as StreamEvent,
    toolCallTurn({ type: "tool_use", id, name: "glob", input: { pattern: "*.ts" } }, `m_${id}`)[0]!,
    { kind: "done", finishReason: "tool_use" },
  ];
}

async function runWithBudget(
  name: string,
  script: StreamEvent[][],
  budget: { maxCostUSD?: number; maxTotalTokens?: number },
): Promise<Session> {
  dir = mkdtempSync(join(tmpdir(), `budget-${name}-`));
  const provider = new ScriptedChatProvider(script);
  session = new Session(`test_budget_${name}`, {
    cwd: dir,
    config: {
      provider: "openai",
      model: "mock",
      apiKey: "x",
      permissionMode: "yolo",
      sandbox: { mode: "off" },
      autoCompact: false,
      autoMemoryEnabled: false,
      ...budget,
    } as never,
    model: "mock",
    provider,
    pluginRuntimes: false,
  });
  await session.lifecycle.init();
  expect(await session.turns.prompt("burn budget")).toBe("started");
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const events = readPersistedEvents(session.id);
    const statuses = events.filter((e) => e.type === "status");
    const last = statuses[statuses.length - 1] as { status?: string } | undefined;
    if (last?.status === "idle") break;
  }
  await session.waitForIdle?.().catch(() => undefined);
  return session;
}

describe("session budget fuse", () => {
  it("cost budget: fuse fires at the turn boundary with audit frame and error", async () => {
    const s = await runWithBudget(
      "cost",
      [
        burningToolTurn("c1", 100, 50, 0.6),
        burningToolTurn("c2", 100, 50, 0.6),
        burningToolTurn("c3", 100, 50, 0.6),
      ],
      { maxCostUSD: 1.0 },
    );
    const events = readPersistedEvents(s.id);
    const fuse = events.find((e) => e.type === "budget_exceeded");
    expect(fuse, "budget_exceeded audit frame persisted").toBeDefined();
    if (fuse?.type === "budget_exceeded") {
      expect(fuse.which).toBe("cost");
      expect(fuse.limit).toBe(1.0);
      expect(fuse.observed).toBeGreaterThanOrEqual(1.0);
    }
    // The fuse stopped the loop: the third scripted turn never ran — two
    // turns burned $1.20 cumulative, crossing $1.00 at the boundary.
    const toolResults = events.filter((e) => e.type === "tool_result");
    expect(toolResults.length).toBeLessThan(3);
    // Explicit recoverable error, not silent truncation.
    const err = events.find((e) => e.type === "error" && e.message.includes("cost budget"));
    expect(err, "recoverable error surfaced").toBeDefined();
  }, 20000);

  it("token budget: provider-independent fuse on cumulative input+output", async () => {
    const s = await runWithBudget(
      "tokens",
      [
        burningToolTurn("c1", 600, 100),
        burningToolTurn("c2", 600, 100),
        burningToolTurn("c3", 600, 100),
      ],
      { maxTotalTokens: 1000 },
    );
    const events = readPersistedEvents(s.id);
    const fuse = events.find((e) => e.type === "budget_exceeded");
    expect(fuse).toBeDefined();
    if (fuse?.type === "budget_exceeded") {
      expect(fuse.which).toBe("tokens");
      expect(fuse.observed).toBeGreaterThanOrEqual(1000);
    }
  }, 20000);

  it("under budget: no fuse, run completes normally", async () => {
    const s = await runWithBudget(
      "under",
      [usageTurn(100, 50, 0.01)],
      { maxCostUSD: 5.0, maxTotalTokens: 100_000 },
    );
    const events = readPersistedEvents(s.id);
    expect(events.find((e) => e.type === "budget_exceeded")).toBeUndefined();
  }, 20000);

  it("uncapped: expensive run never fuses", async () => {
    const s = await runWithBudget(
      "uncapped",
      [usageTurn(900_000, 100_000, 42.0)],
      {},
    );
    const events = readPersistedEvents(s.id);
    expect(events.find((e) => e.type === "budget_exceeded")).toBeUndefined();
  }, 20000);
});

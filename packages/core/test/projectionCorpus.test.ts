// Projection-structural corpus: seeded logs driven through the REAL load and
// recovery pipeline, asserting projection-level invariants per interruption
// class. Behavioral coverage of each class lives in its own suite (killMatrix,
// sessionCancel, rewind, compaction…) — this corpus pins what the unified
// projection must report after recovery, so the projection can serve as the
// single oracle every consumer derives from.

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSession, getSessionsDir, deleteSession } from "@codepilot/session/session.js";
import { foldSessionProjection } from "@codepilot/session-store/projection.js";
import { readFileSync } from "node:fs";
import { sessionPath } from "@codepilot/session/sessionUtils.js";
import type { Event } from "../src/types.js";

const tempHome = process.env.HOME ?? tmpdir();
const ids: string[] = [];

afterEach(() => {
  for (const id of ids) deleteSession(id, { force: true, skipGc: true }).catch(() => undefined);
  ids.length = 0;
});

function seed(id: string, events: object[]): void {
  ids.push(id);
  mkdirSync(getSessionsDir(), { recursive: true });
  writeFileSync(sessionPath(id), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf-8");
}

function user(id: string, text = "q"): object {
  return {
    type: "message",
    id,
    role: "user",
    content: [{ type: "text", text }],
  };
}
function assistant(id: string, text = "a"): object {
  return {
    type: "message",
    id,
    role: "assistant",
    content: [{ type: "text", text }],
  };
}

function freshId(suffix: string): string {
  return `pc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${suffix}`;
}

function projectPersisted(id: string) {
  const events = readFileSync(sessionPath(id), "utf-8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Event)
    .filter((e) => e.type !== "format");
  return foldSessionProjection(events);
}

describe("projection corpus — interruption classes", () => {
  it("crash class: seeded mid-flight log recovers to a structurally clean projection", async () => {
    const id = freshId("crash");
    const cwd = mkdtempSync(join(tempHome, "pc-crash-"));
    // The post-mortem log: a run claimed and never sealed — status stuck at
    // running, one orphan tool_call with no result. This is exactly what a
    // SIGKILL leaves behind (killMatrix covers the real signal end-to-end).
    seed(id, [
      user("u1"),
      {
        type: "status",
        status: "running",
        claim: { executionId: "x1", turn: 1, model: "m", startedAt: 1 },
      },
      { type: "tool_call", id: "tc1", name: "bash", input: { command: "ls" } },
    ]);
    const before = projectPersisted(id);
    expect(before.run.interruptedMidFlight).toBe(true);
    expect(before.tools.unansweredCallIds).toContain("tc1");

    // Loading the session runs crash recovery (seal + idle) in-process.
    const s = await createSession({
      cwd,
      sessionId: id,
      config: { resumeInterruptedTurns: false },
    });
    const after = foldSessionProjection(s.history.getEvents());
    expect(after.run.interruptedMidFlight).toBe(false);
    // The orphan is sealed — no longer an unanswered call awaiting a result.
    expect(after.tools.unansweredCallIds).not.toContain("tc1");
    // Turn numbering must not restart below the crashed claim.
    expect((s as unknown as { turnCounter: number }).turnCounter).toBeGreaterThanOrEqual(1);
    await s.lifecycle.dispose();
    rmSync(cwd, { recursive: true, force: true });
  });

  it("torn-tail class: truncated final line is repaired without phantom state", async () => {
    const id = freshId("torn");
    const cwd = mkdtempSync(join(tempHome, "pc-torn-"));
    ids.push(id);
    mkdirSync(getSessionsDir(), { recursive: true });
    const good = [user("u1"), assistant("a1"), user("u2")].map((e) => JSON.stringify(e)).join("\n");
    // A write torn mid-line — power loss between write and flush.
    writeFileSync(sessionPath(id), `${good}\n{"type":"message","id":"a2","role":"ass`, "utf-8");

    const s = await createSession({ cwd, sessionId: id });
    const p = foldSessionProjection(s.history.getEvents());
    // The intact prefix projects cleanly; the torn fragment invents nothing.
    expect(p.turns.userTurns).toBe(2);
    expect(p.run.interruptedMidFlight).toBe(false);
    expect(p.tools.unansweredCallIds).toEqual([]);
    await s.lifecycle.dispose();
    rmSync(cwd, { recursive: true, force: true });
  });

  it("fork class: child projection inherits parent structure at the cutoff", async () => {
    const parentId = freshId("forkp");
    const cwd = mkdtempSync(join(tempHome, "pc-fork-"));
    seed(parentId, [user("u1", "first"), assistant("a1"), user("u2", "second"), assistant("a2")]);
    const parent = await createSession({ cwd, sessionId: parentId });
    const child = await parent.history.fork();
    const childEvents = child.history.getEvents();
    const p = foldSessionProjection(childEvents);
    // Inherited turns are visible to the child's projection.
    expect(p.turns.userTurns).toBe(2);
    expect(p.run.interruptedMidFlight).toBe(false);
    await child.lifecycle.dispose();
    await parent.lifecycle.dispose();
    rmSync(cwd, { recursive: true, force: true });
  });

  it("compaction class: post-boundary projection reports tier and count", async () => {
    const id = freshId("compact");
    const cwd = mkdtempSync(join(tempHome, "pc-compact-"));
    seed(id, [
      {
        type: "compaction",
        kind: "summary",
        summary: "## Goals\n- earlier work",
        level: "summarize",
        keepFrom: 4,
      },
      user("u5"),
      assistant("a5"),
      { type: "status", status: "idle" },
    ]);
    const s = await createSession({ cwd, sessionId: id });
    const p = foldSessionProjection(s.history.getEvents());
    expect(p.compaction.count).toBe(1);
    expect(p.compaction.lastLevel).toBe("summarize");
    expect(p.run.interruptedMidFlight).toBe(false);
    await s.lifecycle.dispose();
    rmSync(cwd, { recursive: true, force: true });
  });

  it("cancel class: a cancelled turn leaves no false resume signal", async () => {
    const id = freshId("cancel");
    const cwd = mkdtempSync(join(tempHome, "pc-cancel-"));
    // User asked, turn was cancelled: the log ends with an idle seal and no
    // error — a cancel is not a failure, so no retry affordance.
    seed(id, [
      user("u1"),
      {
        type: "status",
        status: "running",
        claim: { executionId: "x1", turn: 1, model: "m", startedAt: 1 },
      },
      assistant("a1", "partial"),
      { type: "status", status: "idle" },
    ]);
    const s = await createSession({ cwd, sessionId: id });
    const p = foldSessionProjection(s.history.getEvents());
    expect(p.run.interruptedMidFlight).toBe(false);
    expect(p.turns.endsInError).toBe(false);
    expect(p.turns.userTurns).toBe(1);
    await s.lifecycle.dispose();
    rmSync(cwd, { recursive: true, force: true });
  });

  it("rewind class: branch structure survives in the projection tree", async () => {
    const id = freshId("rewind");
    const cwd = mkdtempSync(join(tempHome, "pc-rewind-"));
    // A branched log: two children off the same parent node — the rewind
    // shape. Tree metadata travels on the events themselves.
    seed(id, [
      { ...user("u1"), nodeId: "n1" },
      { ...assistant("a1"), nodeId: "n2", treeParent: "n1" },
      { ...user("u2", "branch A"), nodeId: "n3", treeParent: "n2" },
      { ...assistant("a2"), nodeId: "n4", treeParent: "n3" },
      { ...user("u3", "branch B rewind"), nodeId: "n5", treeParent: "n2" },
    ]);
    const s = await createSession({ cwd, sessionId: id });
    const p = foldSessionProjection(s.history.getEvents());
    // The load resolves to ONE active branch path (the rewind target), and the
    // projection is input-faithful: exactly the three nodes of that path, the
    // abandoned branch nowhere in sight. Pinning this matters — a projection
    // that quietly re-inflated dead branches would double-count turns.
    expect(p.branch.tree.order.filter((id) => p.branch.tree.nodes.get(id)?.event.type !== "context_injection")).toHaveLength(3);
    expect(p.turns.userTurns).toBe(2); // u1 shared trunk + u3 the rewind branch, not u2
    expect(p.branch.leafNodeId).toBeDefined();
    await s.lifecycle.dispose();
    rmSync(cwd, { recursive: true, force: true });
  });
});

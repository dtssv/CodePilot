import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  getSessionsDir,
  listSessions,
  resetSessionIndex,
} from "../../src/session/session.js";
import {
  forkChainStampSync,
  loadSessionEventsSync,
} from "@codepilot/session-store/forkChain.js";
import { utimesSync } from "node:fs";

function writeSession(id: string, parentId?: string): void {
  const header = parentId
    ? JSON.stringify({ type: "format", version: 1, forkedFrom: { sessionId: parentId } }) + "\n"
    : "";
  writeFileSync(
    join(getSessionsDir(), `${id}.jsonl`),
    header + JSON.stringify({ type: "message", id: "u1", role: "user", content: [{ type: "text", text: "hi" }] }) + "\n",
    "utf-8",
  );
}

describe("fork lineage in session listings", () => {
  beforeEach(() => {
    mkdirSync(getSessionsDir(), { recursive: true });
    for (const id of ["lin-root", "lin-child", "lin-grand"]) {
      for (const ext of [".jsonl", ".title", ".state", ".cwd"]) {
        rmSync(join(getSessionsDir(), `${id}${ext}`), { force: true });
      }
    }
    resetSessionIndex();
  });
  afterEach(() => {
    resetSessionIndex();
  });

  it("surfaces forkedFromId for forked sessions and none for roots", async () => {
    writeSession("lin-root");
    writeSession("lin-child", "lin-root");
    writeSession("lin-grand", "lin-child");
    const rows = await listSessions();
    expect(rows.find((s) => s.id === "lin-root")?.forkedFromId).toBeUndefined();
    expect(rows.find((s) => s.id === "lin-child")?.forkedFromId).toBe("lin-root");
    expect(rows.find((s) => s.id === "lin-grand")?.forkedFromId).toBe("lin-child");
  });

  it("merged events place the parent prefix before the child's own events", () => {
    const marker = (id: string, text: string, parentId?: string) => {
      const header = parentId
        ? JSON.stringify({ type: "format", version: 1, forkedFrom: { sessionId: parentId } }) + "\n"
        : "";
      writeFileSync(
        join(getSessionsDir(), `${id}.jsonl`),
        header + JSON.stringify({ type: "message", id: `m-${id}`, role: "user", content: [{ type: "text", text }] }) + "\n",
        "utf-8",
      );
    };
    marker("lin-root", "root-event");
    marker("lin-child", "child-event", "lin-root");
    const events = loadSessionEventsSync(getSessionsDir(), "lin-child") as Array<{ id?: string }>;
    const ids = events.map((e) => e.id).filter(Boolean);
    expect(ids.indexOf("m-lin-root")).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf("m-lin-child")).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf("m-lin-root")).toBeLessThan(ids.indexOf("m-lin-child"));
 // and through the grandchild the whole chain stays chronological
    marker("lin-grand", "grand-event", "lin-child");
    const deep = loadSessionEventsSync(getSessionsDir(), "lin-grand") as Array<{ id?: string }>;
    const deepIds = deep.map((e) => e.id).filter(Boolean);
    expect(deepIds.indexOf("m-lin-root")).toBeLessThan(deepIds.indexOf("m-lin-child"));
    expect(deepIds.indexOf("m-lin-child")).toBeLessThan(deepIds.indexOf("m-lin-grand"));
  });

  it("a newer parent mtime propagates into the child's chain stamp", () => {
    writeSession("lin-root");
    writeSession("lin-child", "lin-root");
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(getSessionsDir(), "lin-root.jsonl"), past, past);
    utimesSync(join(getSessionsDir(), "lin-child.jsonl"), past, past);
    const staleStamp = forkChainStampSync(getSessionsDir(), "lin-child");
 // parent appended after the child: the chain stamp must move up to it
    const now = new Date();
    utimesSync(join(getSessionsDir(), "lin-root.jsonl"), now, now);
    const stamp = forkChainStampSync(getSessionsDir(), "lin-child");
    expect(stamp).toBeGreaterThan(staleStamp);
    expect(stamp).toBeGreaterThanOrEqual(now.getTime() - 5_000);
  });

  it("reads lineage through the SQLite index fast path as well", async () => {
    writeSession("lin-root");
    writeSession("lin-child", "lin-root");
    // First list builds/reconciles the index; the second must answer from it
    // with identical lineage.
    await listSessions();
    const rows = await listSessions();
    expect(rows.find((s) => s.id === "lin-child")?.forkedFromId).toBe("lin-root");
  });
});

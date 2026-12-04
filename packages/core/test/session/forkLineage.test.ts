import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  getSessionsDir,
  listSessions,
  resetSessionIndex,
} from "../../src/session/session.js";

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

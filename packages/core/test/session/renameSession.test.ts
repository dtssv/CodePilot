import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  getSessionsDir,
  listSessions,
  renameSession,
  resetSessionIndex,
  setSessionPinned,
} from "../../src/session/session.js";

function writeSession(id: string, user = "hi"): void {
  writeFileSync(
    join(getSessionsDir(), `${id}.jsonl`),
    JSON.stringify({ type: "message", id: "u1", role: "user", content: [{ type: "text", text: user }] }) + "\n",
    "utf-8",
  );
}

describe("renameSession", () => {
  beforeEach(() => {
    mkdirSync(getSessionsDir(), { recursive: true });
    for (const id of ["ren-1", "ren-2", "ren-3"]) {
      for (const ext of [".jsonl", ".title", ".state", ".cwd"]) {
        rmSync(join(getSessionsDir(), `${id}${ext}`), { force: true });
      }
    }
    resetSessionIndex();
  });
  afterEach(() => {
    resetSessionIndex();
  });

  it("overrides the derived title in session listings", async () => {
    writeSession("ren-1", "the original first prompt");
    const derived = (await listSessions()).find((s) => s.id === "ren-1")?.title;
    await renameSession("ren-1", "my investigation");
    const renamed = (await listSessions()).find((s) => s.id === "ren-1")?.title;
    expect(renamed).toBe("my investigation");
    expect(renamed).not.toBe(derived);
  });

  it("clearing the name restores the derived title", async () => {
    writeSession("ren-2", "visible original text");
    await renameSession("ren-2", "temporary");
    await renameSession("ren-2", "   ");
    const title = (await listSessions()).find((s) => s.id === "ren-2")?.title;
    expect(title).toContain("visible original text");
  });

  it("survives pin/archive operations on the session", async () => {
    writeSession("ren-3");
    await renameSession("ren-3", "kept name");
    await setSessionPinned("ren-3", true);
    const title = (await listSessions()).find((s) => s.id === "ren-3")?.title;
    expect(title).toBe("kept name");
  });
});

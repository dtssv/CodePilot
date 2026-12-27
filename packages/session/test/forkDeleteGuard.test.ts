// deleteSession must not silently truncate fork children: a child merges its
// inherited prefix out of the parent's file at load time, so deleting a
// referenced parent is data loss the caller never asked for.

import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { deleteSession, sessionPath, SESSIONS_DIR } from "../src/sessionUtils.js";
import { formatSessionHeaderLine } from "@codepilot/session-store/format.js";

const ids: string[] = [];

function seed(id: string, lines: string[], cwd?: string): void {
  ids.push(id);
  mkdirSync(SESSIONS_DIR, { recursive: true });
  writeFileSync(sessionPath(id), `${lines.join("\n")}\n`, "utf-8");
  if (cwd) writeFileSync(join(SESSIONS_DIR, `${id}.cwd`), cwd, "utf-8");
}

function cleanup(id: string): void {
  for (const suffix of [".jsonl", ".cwd", ".lock", ".jsonl.br"]) {
    const p = join(SESSIONS_DIR, `${id}${suffix}`);
    if (existsSync(p)) rmSync(p, { force: true });
  }
}

afterEach(() => {
  for (const id of ids) cleanup(id);
  ids.length = 0;
});

describe("deleteSession — fork ancestor protection", () => {
  it("refuses to delete a parent that a fork child inherits from, naming the child", async () => {
    const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const parent = `fkp_${stamp}_p`;
    const child = `fkp_${stamp}_c`;
    seed(parent, [
      formatSessionHeaderLine(),
      JSON.stringify({
        type: "message",
        id: "u0",
        role: "user",
        content: [{ type: "text", text: "root turn" }],
      }),
    ]);
    seed(child, [
      formatSessionHeaderLine({ sessionId: parent, atEventIndex: 1 }),
      JSON.stringify({
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "child turn" }],
      }),
    ]);

    await expect(deleteSession(parent)).rejects.toThrow(child);
    // The parent survives untouched.
    expect(existsSync(sessionPath(parent))).toBe(true);
    // Deleting the child first is always fine (nobody inherits from it).
    await deleteSession(child, { skipGc: true });
    expect(existsSync(sessionPath(child))).toBe(false);
    // Now the parent is unreferenced and deletable.
    await deleteSession(parent, { skipGc: true });
    expect(existsSync(sessionPath(parent))).toBe(false);
  });

  it("force deletion proceeds despite fork children (explicit data-loss acknowledgment)", async () => {
    const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const parent = `fkf_${stamp}_p`;
    const child = `fkf_${stamp}_c`;
    seed(parent, [formatSessionHeaderLine()]);
    seed(child, [formatSessionHeaderLine({ sessionId: parent, atEventIndex: 0 })]);

    await deleteSession(parent, { force: true, skipGc: true });
    expect(existsSync(sessionPath(parent))).toBe(false);
  });

  it("cold parents (compressed) are protected too", async () => {
    const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const parent = `fkc_${stamp}_p`;
    const child = `fkc_${stamp}_c`;
    // Parent exists ONLY in cold form: .jsonl.br present, .jsonl absent.
    ids.push(parent);
    mkdirSync(SESSIONS_DIR, { recursive: true });
    const { compressSessionText } = await import("@codepilot/session-store/compression.js");
    const text = `${formatSessionHeaderLine()}\n`;
    writeFileSync(join(SESSIONS_DIR, `${parent}.jsonl.br`), compressSessionText(text));
    seed(child, [formatSessionHeaderLine({ sessionId: parent, atEventIndex: 0 })]);

    await expect(deleteSession(parent)).rejects.toThrow(child);
  });
});

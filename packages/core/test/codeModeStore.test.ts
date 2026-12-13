// Tests for the codemode script-store backing: per-session JSON files with
// atomic writes and in-process write serialization.

import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, realpathSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  applyCodeModeStoreWrites,
  codeModeStorePath,
  readCodeModeStore,
} from "@codepilot/tools/codeModeStore.js";

function realTmpdir(): string {
  return realpathSync(tmpdir());
}

describe("codeModeStore backing", () => {
  it("reads a missing store as empty", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cms-"));
    expect(await readCodeModeStore(dir, "no-such-session")).toEqual({});
    rmSync(dir, { recursive: true, force: true });
  });

  it("applies set and delete writes across reads", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cms-"));
    await applyCodeModeStoreWrites(dir, "s1", { a: 1, b: { nested: true } }, []);
    await applyCodeModeStoreWrites(dir, "s1", { c: 3 }, ["a"]);
    const store = await readCodeModeStore(dir, "s1");
    expect(store).toEqual({ b: { nested: true }, c: 3 });
    rmSync(dir, { recursive: true, force: true });
  });

  it("stores are isolated per session", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cms-"));
    await applyCodeModeStoreWrites(dir, "sa", { mine: "a" }, []);
    await applyCodeModeStoreWrites(dir, "sb", { mine: "b" }, []);
    expect((await readCodeModeStore(dir, "sa")).mine).toBe("a");
    expect((await readCodeModeStore(dir, "sb")).mine).toBe("b");
    rmSync(dir, { recursive: true, force: true });
  });

  it("a corrupt store file reads as empty rather than throwing", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cms-"));
    const path = codeModeStorePath(dir, "corrupt");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{not json", "utf-8");
    expect(await readCodeModeStore(dir, "corrupt")).toEqual({});
    rmSync(dir, { recursive: true, force: true });
  });

  it("concurrent writers serialize — no lost keys", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cms-"));
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        applyCodeModeStoreWrites(dir, "race", { [`key${i}`]: i }, []),
      ),
    );
    const store = await readCodeModeStore(dir, "race");
    for (let i = 0; i < 8; i++) expect(store[`key${i}`]).toBe(i);
    rmSync(dir, { recursive: true, force: true });
  });

  it("the on-disk file is valid JSON after each write", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cms-"));
    await applyCodeModeStoreWrites(dir, "s2", { x: [1, 2, 3] }, []);
    const raw = readFileSync(codeModeStorePath(dir, "s2"), "utf-8");
    const parsed = JSON.parse(raw);
    expect(parsed.entries.x.v).toEqual([1, 2, 3]);
    expect(typeof parsed.seq).toBe("number");
    rmSync(dir, { recursive: true, force: true });
  });
});

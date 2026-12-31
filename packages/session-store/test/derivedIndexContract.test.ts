import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openSessionIndex, type SessionIndex, type SqliteDriverName } from "../src/derivedIndex.js";
import { loadSqlite } from "../src/sqlite/driver.js";

function writeSession(dir: string, id: string, user: string): void {
  writeFileSync(join(dir, `${id}.jsonl`), `${JSON.stringify({ type: "message", id: "u1", role: "user", content: [{ type: "text", text: user }] })}\n`, "utf-8");
}

function runContract(idx: SessionIndex, dir: string): void {
  writeSession(dir, "s1", "alpha needle");
  writeFileSync(join(dir, "s1.cwd"), "/work/a", "utf-8");
  writeSession(dir, "s2", "beta");
  writeFileSync(join(dir, "s2.cwd"), "/work/b", "utf-8");
  writeSession(dir, "s3", "gamma needle");
  writeFileSync(join(dir, "s3.cwd"), "/work/a", "utf-8");

  expect(
    idx
      .list("/work/a")
      .map((s) => s.id)
      .sort(),
  ).toEqual(["s1", "s3"]);
  expect(
    idx
      .search("needle", { cwd: "/work/a" })
      .map((s) => s.id)
      .sort(),
  ).toEqual(["s1", "s3"]);

  const page1 = idx.listPage({ limit: 2 });
  expect(page1.sessions).toHaveLength(2);
  expect(page1.nextCursor).toBeTruthy();
  const page2 = idx.listPage({ limit: 2, cursor: page1.nextCursor });
  const ids = [...page1.sessions, ...page2.sessions].map((s) => s.id);
  expect(new Set(ids).size).toBe(3);

  const search1 = idx.searchPage("needle", { limit: 1 });
  expect(search1.sessions).toHaveLength(1);
  expect(search1.nextCursor).toBeTruthy();
  const search2 = idx.searchPage("needle", {
    limit: 1,
    cursor: search1.nextCursor,
  });
  expect(search2.sessions).toHaveLength(1);
  expect(search1.sessions[0]!.id).not.toBe(search2.sessions[0]!.id);

  appendFileSync(join(dir, "s2.jsonl"), `${JSON.stringify({ type: "message", id: "a1", role: "assistant", content: [{ type: "text", text: "ok" }] })}\n`);
  expect(idx.list().find((s) => s.id === "s2")?.messageCount).toBe(2);

  writeSession(dir, "s2", "beta rewritten and longer than the first copy");
  expect(idx.list().find((s) => s.id === "s2")?.title).toBe("beta rewritten and longer than the first copy");
}

function supportsNodeSqlite(): boolean {
  const [major = 0, minor = 0] = process.versions.node.split(".").map((part) => Number(part));
  return major > 22 || (major === 22 && minor >= 5);
}

const drivers: SqliteDriverName[] = (supportsNodeSqlite() ? ["better-sqlite3", "node:sqlite"] : ["better-sqlite3"]).filter(
  (driver) => loadSqlite(driver) !== null,
) as SqliteDriverName[];
const hasBun = spawnSync("bun", ["--version"], { encoding: "utf8" }).status === 0;

describe("session index driver contract", () => {
  let dir: string | null = null;
  let idx: SessionIndex | null = null;

  afterEach(() => {
    idx?.close();
    idx = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  for (const driver of drivers) {
    it(`${driver}: list filter, stable page cursor, search, rebuild, and append-only incremental parse`, () => {
      dir = mkdtempSync(join(tmpdir(), "sidx-drv-"));
      const opened = openSessionIndex(dir, driver);
      if (!opened) {
        expect(opened, `${driver} must open in this runtime`).not.toBeNull();
        return;
      }
      idx = opened;
      runContract(idx, dir);

      idx.close();
      rmSync(join(dir, "index.db"), { force: true });
      rmSync(join(dir, "index.db-wal"), { force: true });
      rmSync(join(dir, "index.db-shm"), { force: true });
      idx = openSessionIndex(dir, driver);
      expect(idx).not.toBeNull();
      expect(
        idx!
          .list()
          .map((s) => s.id)
          .sort(),
      ).toEqual(["s1", "s2", "s3"]);
    });
  }

  it.skipIf(!hasBun)("bun:sqlite: same list/search/page/rebuild contract", () => {
    dir = mkdtempSync(join(tmpdir(), "sidx-bun-"));
    const script = fileURLToPath(new URL("./derivedIndexBunContract.ts", import.meta.url));
    const ran = spawnSync("bun", [script, dir], { encoding: "utf8" });
    expect(ran.status, ran.stderr || ran.stdout).toBe(0);
  });

  it("warm listPage cost stays well below a full reparse of a larger corpus", () => {
    dir = mkdtempSync(join(tmpdir(), "sidx-perf-"));
    idx = openSessionIndex(dir, "better-sqlite3") ?? openSessionIndex(dir);
    expect(idx).not.toBeNull();
    const writeCorpus = (n: number) => {
      for (let i = 0; i < n; i++) writeSession(dir!, `p${n}_${i}`, `session ${i} body`);
    };
    const measureBatch = (): number => {
      let best = Number.POSITIVE_INFINITY;
      for (let round = 0; round < 5; round++) {
        const started = performance.now();
        for (let i = 0; i < 8; i++) idx!.listPage({ limit: 10 });
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    writeCorpus(40);
    idx!.listPage({ limit: 10 });
    const ms40 = measureBatch();
    writeCorpus(160);
    idx!.listPage({ limit: 10 });
    const ms160 = measureBatch();
    expect(ms160 / Math.max(ms40, 5)).toBeLessThan(8);
  });
});

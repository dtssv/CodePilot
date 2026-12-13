// Tests for the shared sub-agent task board: event-sourced fold, single-owner
// claim contention, owner-gated complete/update, and fail-soft reads. The
// board is a plain JSONL file under a temp project-state dir.

import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { TaskBoard, foldTasks, type TaskBoardEntry } from "@codepilot/subagent/taskBoard.js";

async function freshDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "taskboard-"));
}

describe("foldTasks", () => {
  it("folds create → claim → complete into a done task", () => {
    const entries: TaskBoardEntry[] = [
      { kind: "create", id: "t1", title: "A", at: 1 },
      { kind: "claim", id: "t1", owner: "s1", at: 2 },
      { kind: "complete", id: "t1", owner: "s1", result: "ok", at: 3 },
    ];
    const t = foldTasks(entries).get("t1")!;
    expect(t.status).toBe("done");
    expect(t.owner).toBe("s1");
    expect(t.result).toBe("ok");
  });

  it("drops a claim on an already-claimed task (replay stays consistent)", () => {
    const entries: TaskBoardEntry[] = [
      { kind: "create", id: "t1", title: "A", at: 1 },
      { kind: "claim", id: "t1", owner: "s1", at: 2 },
      { kind: "claim", id: "t1", owner: "s2", at: 3 },
    ];
    const t = foldTasks(entries).get("t1")!;
    expect(t.owner).toBe("s1");
  });

  it("ignores complete/update from a non-owner", () => {
    const entries: TaskBoardEntry[] = [
      { kind: "create", id: "t1", title: "A", at: 1 },
      { kind: "claim", id: "t1", owner: "s1", at: 2 },
      { kind: "complete", id: "t1", owner: "s2", at: 3 },
      { kind: "update", id: "t1", owner: "s2", note: "x", at: 4 },
    ];
    const t = foldTasks(entries).get("t1")!;
    expect(t.status).toBe("claimed");
    expect(t.notes).toEqual([]);
  });

  it("drops actions on an unknown task", () => {
    const entries: TaskBoardEntry[] = [{ kind: "claim", id: "ghost", owner: "s1", at: 1 }];
    expect(foldTasks(entries).size).toBe(0);
  });
});

describe("TaskBoard", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await freshDir();
  });

  it("creates, claims, completes, and lists a task", async () => {
    const board = new TaskBoard(dir);
    const created = await board.create("do the thing", "with detail");
    expect(created.ok).toBe(true);
    const id = created.task!.id;

    const claim = await board.claim(id, "s1");
    expect(claim.ok).toBe(true);
    expect(claim.task!.status).toBe("claimed");

    const done = await board.complete(id, "s1", "finished");
    expect(done.ok).toBe(true);
    expect(done.task!.status).toBe("done");
    expect(done.task!.result).toBe("finished");

    const all = await board.list();
    expect(all).toHaveLength(1);
    expect(all[0]!.title).toBe("do the thing");
  });

  it("rejects a second claimant (single owner)", async () => {
    const board = new TaskBoard(dir);
    const id = (await board.create("shared")).task!.id;
    expect((await board.claim(id, "s1")).ok).toBe(true);
    const second = await board.claim(id, "s2");
    expect(second.ok).toBe(false);
    expect(second.reason).toContain("already claimed by s1");
  });

  it("rejects complete/update from a non-owner", async () => {
    const board = new TaskBoard(dir);
    const id = (await board.create("x")).task!.id;
    await board.claim(id, "s1");
    expect((await board.complete(id, "s2")).ok).toBe(false);
    expect((await board.update(id, "s2", "note")).ok).toBe(false);
    // The real owner still can.
    expect((await board.update(id, "s1", "note")).ok).toBe(true);
    expect((await board.get(id))!.notes).toEqual(["note"]);
  });

  it("rejects claiming an unknown task", async () => {
    const board = new TaskBoard(dir);
    const r = await board.claim("nope", "s1");
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("unknown task");
  });

  it("returns an empty board for a missing file", async () => {
    const board = new TaskBoard(dir);
    expect(await board.list()).toEqual([]);
    expect(await board.get("anything")).toBeNull();
  });

  it("skips corrupt lines but keeps valid ones (fail-soft read)", async () => {
    const board = new TaskBoard(dir);
    const id = (await board.create("valid")).task!.id;
    const file = join(dir, "taskboard.jsonl");
    const raw = await readFile(file, "utf-8");
    await writeFile(file, raw + "{ not json\n" + "\n", "utf-8");
    const all = await board.list();
    expect(all).toHaveLength(1);
    expect(all[0]!.id).toBe(id);
  });

  it("persists across board instances (replay from disk)", async () => {
    const id = (await new TaskBoard(dir).create("persisted")).task!.id;
    await new TaskBoard(dir).claim(id, "s1");
    const reloaded = await new TaskBoard(dir).get(id);
    expect(reloaded!.status).toBe("claimed");
    expect(reloaded!.owner).toBe("s1");
  });
});

describe("foldTasks lifecycle extensions", () => {
  it("release returns a claimed task to open; a peer can then claim it", () => {
    const entries: TaskBoardEntry[] = [
      { kind: "create", id: "t1", title: "A", at: 1 },
      { kind: "claim", id: "t1", owner: "s1", at: 2 },
      { kind: "release", id: "t1", owner: "s1", at: 3 },
      { kind: "claim", id: "t1", owner: "s2", at: 4 },
    ];
    const t = foldTasks(entries).get("t1")!;
    expect(t.status).toBe("claimed");
    expect(t.owner).toBe("s2");
  });

  it("drops a release from a non-owner", () => {
    const entries: TaskBoardEntry[] = [
      { kind: "create", id: "t1", title: "A", at: 1 },
      { kind: "claim", id: "t1", owner: "s1", at: 2 },
      { kind: "release", id: "t1", owner: "s2", at: 3 },
    ];
    expect(foldTasks(entries).get("t1")!.owner).toBe("s1");
  });

  it("reopen clears owner and result; delete removes the task", () => {
    const entries: TaskBoardEntry[] = [
      { kind: "create", id: "t1", title: "A", at: 1 },
      { kind: "claim", id: "t1", owner: "s1", at: 2 },
      { kind: "complete", id: "t1", owner: "s1", result: "bad", at: 3 },
      { kind: "reopen", id: "t1", at: 4 },
    ];
    const t = foldTasks(entries).get("t1")!;
    expect(t.status).toBe("open");
    expect(t.owner).toBeUndefined();
    expect(t.result).toBeUndefined();
    const deleted = foldTasks([...entries, { kind: "delete", id: "t1", at: 5 }]);
    expect(deleted.has("t1")).toBe(false);
  });

  it("a claim appended before its blockers finished is void on replay", () => {
    const entries: TaskBoardEntry[] = [
      { kind: "create", id: "t1", title: "base", at: 1 },
      { kind: "create", id: "t2", title: "dep", blockedBy: ["t1"], at: 2 },
      { kind: "claim", id: "t2", owner: "s1", at: 3 },
    ];
    expect(foldTasks(entries).get("t2")!.status).toBe("open");
  });
});

describe("TaskBoard dependencies and lifecycle", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await freshDir();
  });

  it("refuses to claim while a blocker is unfinished, allows it after", async () => {
    const board = new TaskBoard(dir);
    const base = (await board.create("base")).task!.id;
    const dep = (await board.create("dependent", undefined, { blockedBy: [base] })).task!.id;

    const early = await board.claim(dep, "s1");
    expect(early.ok).toBe(false);
    expect(early.reason).toContain("blocked by unfinished dependencies");

    await board.claim(base, "s2");
    expect((await board.claim(dep, "s1")).ok).toBe(false);
    await board.complete(base, "s2");
    expect((await board.claim(dep, "s1")).ok).toBe(true);
  });

  it("rejects creation with an unknown dependency", async () => {
    const board = new TaskBoard(dir);
    const r = await board.create("x", undefined, { blockedBy: ["ghost"] });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("unknown dependency task ghost");
  });

  it("exactly one of two racing claims wins", async () => {
    const board = new TaskBoard(dir);
    const id = (await board.create("contended")).task!.id;
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => new TaskBoard(dir).claim(id, `s${i}`)),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toHaveLength(7);
    expect((await board.get(id))!.status).toBe("claimed");
  });

  it("warns on overlapping write scopes with another claimed task", async () => {
    const board = new TaskBoard(dir);
    const a = (await board.create("a", undefined, { writeScopes: ["src/auth/"] })).task!.id;
    const b = (await board.create("b", undefined, { writeScopes: ["src/auth/login.ts"] })).task!.id;
    const c = (await board.create("c", undefined, { writeScopes: ["src/other/"] })).task!.id;
    await board.claim(a, "s1");
    const overlap = await board.claim(b, "s2");
    expect(overlap.ok).toBe(true);
    expect(overlap.warnings?.join(" ")).toContain("write scopes overlap");
    const disjoint = await board.claim(c, "s3");
    expect(disjoint.ok).toBe(true);
    expect(disjoint.warnings).toBeUndefined();
  });


  it("rejects claiming a task that is already done", async () => {
    const board = new TaskBoard(dir);
    const id = (await board.create("finished")).task!.id;
    await board.claim(id, "s1");
    await board.complete(id, "s1", "done");
    const again = await board.claim(id, "s2");
    expect(again.ok).toBe(false);
    expect(again.reason).toContain("already done");
  });

  it("release and reopen move tasks back to open", async () => {
    const board = new TaskBoard(dir);
    const a = (await board.create("a")).task!.id;
    await board.claim(a, "s1");
    expect((await board.release(a, "s2")).ok).toBe(false);
    expect((await board.release(a, "s1")).ok).toBe(true);
    expect((await board.get(a))!.status).toBe("open");

    await board.claim(a, "s2");
    await board.complete(a, "s2", "weak");
    expect((await board.reopen(a)).ok).toBe(true);
    const t = (await board.get(a))!;
    expect(t.status).toBe("open");
    expect(t.result).toBeUndefined();
  });

  it("delete removes a task and unknown ids fail softly", async () => {
    const board = new TaskBoard(dir);
    const a = (await board.create("a")).task!.id;
    expect((await board.remove(a)).ok).toBe(true);
    expect(await board.get(a)).toBeNull();
    expect((await board.remove("ghost")).ok).toBe(false);
    expect((await board.reopen("ghost")).ok).toBe(false);
  });

  it("recovers from a stale abandoned lock", async () => {
    const board = new TaskBoard(dir);
    const id = (await board.create("a")).task!.id;
    const { mkdir, utimes } = await import("node:fs/promises");
    const lockDir = join(dir, "taskboard.jsonl.lock");
    await mkdir(lockDir);
    const longAgo = new Date(Date.now() - 60_000);
    await utimes(lockDir, longAgo, longAgo);
    expect((await board.claim(id, "s1")).ok).toBe(true);
  });
});

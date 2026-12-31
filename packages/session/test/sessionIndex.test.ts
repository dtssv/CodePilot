import { mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSessionIndex, type SessionIndex } from "@codepilot/session-store/derivedIndex.js";
import { afterEach, describe, expect, it } from "vitest";
import { compressSessionText } from "../src/sessionUtils.js";

function writeSession(
  dir: string,
  id: string,
  opts: {
    user?: string;
    assistant?: string;
    model?: string;
    mode?: string;
    messages?: boolean;
    status?: string;
    displayAs?: string;
  } = {},
): void {
  const lines: string[] = [];
  if (opts.mode) lines.push(JSON.stringify({ type: "mode", mode: opts.mode }));
  if (opts.messages !== false) {
    lines.push(
      JSON.stringify({
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: opts.user ?? "hi" }],
        ...(opts.displayAs ? { displayAs: opts.displayAs } : {}),
      }),
    );
    lines.push(
      JSON.stringify({
        type: "message",
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: opts.assistant ?? "ok" }],
        ...(opts.model ? { model: opts.model } : {}),
      }),
    );
  }
  if (opts.status) lines.push(JSON.stringify({ type: "status", status: opts.status }));
  writeFileSync(join(dir, `${id}.jsonl`), lines.join("\n") + (lines.length ? "\n" : ""), "utf-8");
}

describe("sessionIndex (SQLite metadata index)", () => {
  let dir: string | null = null;
  let idx: SessionIndex | null = null;

  afterEach(() => {
    idx?.close();
    idx = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  function open(): SessionIndex {
    dir = mkdtempSync(join(tmpdir(), "sidx-"));
    const i = openSessionIndex(dir);
    expect(i, "better-sqlite3 should be available in tests").not.toBeNull();
    idx = i!;
    return idx;
  }

  it("lists sessions newest-first with enriched metadata", () => {
    const i = open();
    writeSession(dir!, "s1", { user: "first", model: "m-a", mode: "agent" });
    // Ensure s2 has a strictly newer mtime for deterministic ordering.
    writeSession(dir!, "s2", { user: "second", model: "m-b" });
    const now = Date.now() / 1000;
    utimesSync(join(dir!, "s1.jsonl"), now - 10, now - 10);
    utimesSync(join(dir!, "s2.jsonl"), now, now);
    const list = i.list();
    expect(list.map((s) => s.id)).toEqual(["s2", "s1"]);
    const s1 = list.find((s) => s.id === "s1")!;
    expect(s1.title).toBe("first");
    expect(s1.model).toBe("m-a");
    expect(s1.mode).toBe("agent");
    expect(s1.messageCount).toBe(2);
  });

  it("derives the cold title from displayAs for slash-expanded prompts", () => {
    const i = open();
    writeSession(dir!, "browser", {
      user: "The user explicitly invoked browser control. Complete the task below by driving the controlled browser.",
      displayAs: "/browser 帮我完成bilibili lv6任务",
    });
    expect(i.list().find((s) => s.id === "browser")!.title).toBe("帮我完成bilibili lv6任务");
  });

  it("excludes drafts (no messages yet)", () => {
    const i = open();
    writeSession(dir!, "draft", { messages: false });
    writeSession(dir!, "real", { user: "hello" });
    expect(i.list().map((s) => s.id)).toEqual(["real"]);
  });

  it("get() returns the last indexed snapshot without requiring another list()", () => {
    const i = open();
    writeSession(dir!, "s1", { user: "hello", model: "m-a" });
    expect(i.get("s1")).toBeUndefined();
    i.list();
    expect(i.get("s1")).toMatchObject({ id: "s1", model: "m-a" });
    expect(i.get("missing")).toBeUndefined();
  });

  it("resolves a forked child's inherited metadata", () => {
    const i = open();
    writeSession(dir!, "parent", {
      user: "inherited question",
      model: "m-parent",
    });
    writeFileSync(
      join(dir!, "child.jsonl"),
      JSON.stringify({
        type: "format",
        version: 1,
        forkedFrom: { sessionId: "parent" },
      }) +
        "\n" +
        JSON.stringify({
          type: "message",
          id: "c1",
          role: "user",
          content: [{ type: "text", text: "child followup" }],
        }) +
        "\n",
      "utf-8",
    );
    const child = i.list().find((s) => s.id === "child")!;
    expect(child.messageCount).toBe(3);
    expect(child.model).toBe("m-parent");
    expect(child.title).toBe("inherited question");
    expect(i.search("inherited").map((s) => s.id)).toContain("child");
  });

  it("suspended() returns only sessions whose last status is in-flight", () => {
    const i = open();
    writeSession(dir!, "running", {
      user: "crashed mid-run",
      status: "running",
    });
    writeSession(dir!, "waiting", {
      user: "awaiting perm",
      status: "waiting_permission",
    });
    writeSession(dir!, "idle", { user: "finished", status: "idle" });
    writeSession(dir!, "nostatus", { user: "no status line at all" });
    writeFileSync(join(dir!, "running.cwd"), "/work/x", "utf-8");
    const ids = i
      .suspended()
      .map((s) => s.id)
      .sort();
    expect(ids).toEqual(["running", "waiting"]);
    const run = i.suspended().find((s) => s.id === "running")!;
    expect(run.lastStatus).toBe("running");
    expect(run.cwd).toBe("/work/x");
  });

  it("indexes the latest goal status so boot recovery skips finished goals", () => {
    const i = open();
    const writeGoalSession = (id: string, status: "running" | "completed" | "blocked") => {
      const lines = [
        JSON.stringify({ type: "message", id: "u1", role: "user", content: [{ type: "text", text: "goal" }] }),
        JSON.stringify({ type: "goal_request", goalId: `g-${id}`, objective: "ship it" }),
        JSON.stringify({ type: "goal_progress", goalId: `g-${id}`, objective: "ship it", round: 1, status }),
      ];
      writeFileSync(join(dir!, `${id}.jsonl`), `${lines.join("\n")}\n`, "utf-8");
    };
    writeGoalSession("active", "running");
    writeGoalSession("done", "completed");
    writeGoalSession("blocked", "blocked");
    const active = i.activeGoalSessions();
    expect(active.map((s) => s.id)).toEqual(["active"]);
    expect(active[0]!.cwd).toBeDefined();
  });

  it("throttles stale list reads until invalidated or the interval elapses", () => {
    dir = mkdtempSync(join(tmpdir(), "sidx-throttle-"));
    const throttled = openSessionIndex(dir, undefined, { reconcileMinIntervalMs: 60_000 });
    expect(throttled).not.toBeNull();
    idx = throttled;
    writeSession(dir, "first", { user: "first" });
    expect(idx!.list().map((s) => s.id)).toEqual(["first"]);
    writeSession(dir, "second", { user: "second" });
    // Throttled polling read keeps the last reconciled snapshot.
    expect(idx!.list(undefined, { fresh: false }).map((s) => s.id)).toEqual(["first"]);
    // A known local mutation clears the throttle.
    idx!.invalidate();
    expect(
      idx!
        .list(undefined, { fresh: false })
        .map((s) => s.id)
        .sort(),
    ).toEqual(["first", "second"]);
    // Fresh reads always reconcile regardless of the interval.
    writeSession(dir, "third", { user: "third" });
    expect(
      idx!
        .list()
        .map((s) => s.id)
        .sort(),
    ).toEqual(["first", "second", "third"]);
  });

  it("indexes a cold (compressed) session so it stays listable/searchable", () => {
    const i = open();
    writeSession(dir!, "warm", { user: "still live" });
    // A cold session on disk: only a `.jsonl.br`, no plaintext.
    const coldJsonl =
      JSON.stringify({
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "archived cold session" }],
      }) +
      "\n" +
      JSON.stringify({
        type: "message",
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        model: "m-cold",
      }) +
      "\n";
    writeFileSync(join(dir!, "cold.jsonl.br"), compressSessionText(coldJsonl));
    const list = i.list();
    const cold = list.find((s) => s.id === "cold");
    expect(cold, "cold session should be listed").toBeTruthy();
    expect(cold!.title).toBe("archived cold session");
    expect(cold!.model).toBe("m-cold");
    expect(cold!.messageCount).toBe(2);
    // Searchable by its (decompressed) metadata.
    expect(i.search("archived cold").map((s) => s.id)).toContain("cold");
  });

  it("filters by cwd (strict; unknown excluded)", () => {
    const i = open();
    writeSession(dir!, "a", { user: "x" });
    writeSession(dir!, "b", { user: "y" });
    writeFileSync(join(dir!, "a.cwd"), "/work/alpha", "utf-8");
    writeFileSync(join(dir!, "b.cwd"), "/work/beta", "utf-8");
    const alpha = i.list("/work/alpha");
    expect(alpha.map((s) => s.id)).toEqual(["a"]);
  });

  it("searches metadata (title, cwd, first user message)", () => {
    const i = open();
    writeSession(dir!, "t", { user: "typechecker crash" });
    writeSession(dir!, "o", { user: "unrelated" });
    writeFileSync(join(dir!, "o.cwd"), "/projects/billing", "utf-8");
    expect(i.search("typechecker").map((s) => s.id)).toEqual(["t"]);
    // cwd match
    expect(i.search("billing").map((s) => s.id)).toEqual(["o"]);
    // empty query returns everything
    expect(i.search("").length).toBe(2);
    // limit respected
    expect(i.search("", { limit: 1 }).length).toBe(1);
  });

  it("FTS5 trigram finds assistant body text and CJK without scanning JSONL again", () => {
    const i = open();
    writeSession(dir!, "en", {
      user: "hello",
      assistant: "the flugelhorn calibration failed mid-pipeline",
    });
    writeSession(dir!, "zh", {
      user: "你好",
      assistant: "类型检查器在压缩阶段崩溃了",
    });
    writeSession(dir!, "noise", {
      user: "other",
      assistant: "nothing relevant",
    });
    // English body substring (≥3 chars for trigram)
    expect(i.search("flugelhorn").map((s) => s.id)).toContain("en");
    // CJK trigram
    expect(i.search("压缩阶段").map((s) => s.id)).toContain("zh");
    expect(i.search("flugelhorn").map((s) => s.id)).not.toContain("noise");
  });

  it("finds 2-char CJK body queries via the LIKE fallback (no full trigram)", async () => {
    const i = open();
    writeSession(dir!, "zh2", {
      user: "问题",
      assistant: "登录接口在压缩阶段返回了异常",
    });
    writeSession(dir!, "noise2", {
      user: "other",
      assistant: "nothing relevant",
    });
    // "登录" is 2 chars — no complete trigram, must hit the LIKE fallback.
    const hits = i.search("登录").map((s) => s.id);
    expect(hits).toContain("zh2");
    expect(hits).not.toContain("noise2");
  });

  it("title matches rank above body/cwd matches", () => {
    const i = open();
    // `body` must match ONLY in the body: give it a title sidecar with no
    // "alpha", so its title does not also score 100 (without a .title the title
    // falls back to the first user message, which would then match the query
    // too and leave the order decided by a filesystem-mtime tie-break, which
    // behaves differently across file systems' timestamp granularity).
    writeSession(dir!, "body", { user: "mentions alpha deep in text" });
    writeFileSync(join(dir!, "body.title"), "some unrelated heading", "utf-8");
    writeSession(dir!, "titled", { user: "whatever" });
    writeFileSync(join(dir!, "titled.title"), "alpha release", "utf-8");
    const out = i.search("alpha");
    expect(out[0]!.id).toBe("titled"); // score 100 (title) before score 1 (body)
  });

  it("reconciles incrementally — picks up changed files, leaves others", () => {
    const i = open();
    writeSession(dir!, "s1", { user: "one" });
    writeSession(dir!, "s2", { user: "two" });
    expect(i.list().length).toBe(2);

    // Change only s2 (new content + newer mtime).
    writeSession(dir!, "s2", { user: "two edited" });
    const now = Date.now() / 1000;
    utimesSync(join(dir!, "s2.jsonl"), now + 5, now + 5);

    const list = i.list();
    expect(list.find((s) => s.id === "s2")!.title).toBe("two edited");
    expect(list.find((s) => s.id === "s1")!.title).toBe("one"); // untouched
  });

  it("picks up a title sidecar written after the session file", () => {
    const i = open();
    writeSession(dir!, "s1", { user: "initial prompt" });
    expect(i.list().find((s) => s.id === "s1")!.title).toBe("initial prompt");
    // Auto-title lands in a sidecar AFTER indexing — the stamp folds sidecar
    // mtimes, so the next list() reflects it.
    writeFileSync(join(dir!, "s1.title"), "A nicer title", "utf-8");
    const now = Date.now() / 1000;
    utimesSync(join(dir!, "s1.title"), now + 5, now + 5);
    expect(i.list().find((s) => s.id === "s1")!.title).toBe("A nicer title");
  });

  it("drops rows whose files are deleted", () => {
    const i = open();
    writeSession(dir!, "keep", { user: "a" });
    writeSession(dir!, "gone", { user: "b" });
    expect(i.list().length).toBe(2);
    unlinkSync(join(dir!, "gone.jsonl"));
    expect(i.list().map((s) => s.id)).toEqual(["keep"]);
  });

  it("survives a second index handle on the same dir (cross-process shape)", () => {
    const i = open();
    writeSession(dir!, "s1", { user: "shared" });
    expect(i.list().length).toBe(1);
    // A second handle (e.g. a standalone CLI process) opening the same index.db
    // must not error and must see the same row via WAL.
    const i2 = openSessionIndex(dir!);
    expect(i2).not.toBeNull();
    try {
      expect(i2!.list().map((s) => s.id)).toEqual(["s1"]);
      writeSession(dir!, "s2", { user: "added by proc 2" });
      const now = Date.now() / 1000;
      utimesSync(join(dir!, "s2.jsonl"), now + 5, now + 5);
      // i2 reconciles the new file; i1 then sees it too.
      expect(i2!.list().length).toBe(2);
      expect(i.list().length).toBe(2);
    } finally {
      i2!.close();
    }
  });

  it("returns null-safe when the directory does not exist yet", () => {
    const missing = join(tmpdir(), `sidx-missing-${Date.now()}`);
    const i = openSessionIndex(missing);
    // Open may still succeed (creates the file lazily); list on an empty/missing
    // dir yields an empty array without throwing.
    if (i) {
      expect(i.list()).toEqual([]);
      i.close();
      rmSync(missing, { recursive: true, force: true });
    }
  });

  it("drops and rebuilds the table on a schema-version mismatch (derived index invariant)", () => {
    // The index is a DERIVED cache: on a schema bump it must DROP the prior table
    // and rebuild from the JSONL source of truth — never crash, never serve rows
    // from an incompatible schema. Simulate an older index by stamping a wrong
    // user_version into index.db, then reopening.
    const d = mkdtempSync(join(tmpdir(), "sidx-schema-"));
    try {
      writeSession(d, "s1", { user: "before bump" });
      const first = openSessionIndex(d)!;
      expect(first.list().map((s) => s.id)).toEqual(["s1"]);
      first.close();

      // Reach into the DB and set a stale user_version so the next open sees a
      // schema mismatch and must rebuild.
      // better-sqlite3 belongs to session-store. Resolving from this test file
      // misses it under pnpm's isolated node_modules. Use whichever driver is
      // actually usable on this Node ABI (node:sqlite is the Node fallback).
      const req = createRequire(new URL("../../session-store/package.json", import.meta.url));
      try {
        const DatabaseCtor = req("better-sqlite3") as typeof import("better-sqlite3");
        const raw = new DatabaseCtor(join(d, "index.db"));
        raw.pragma("user_version = 0");
        raw.close();
      } catch {
        const { DatabaseSync } = req("node:sqlite") as { DatabaseSync: new (path: string) => { exec(sql: string): void; close(): void } };
        const raw = new DatabaseSync(join(d, "index.db"));
        raw.exec("PRAGMA user_version = 0");
        raw.close();
      }

      // Reopen: the mismatch drops+recreates the table, then reconcile repopulates
      // from the JSONL on disk. The session must still be listed, exactly once.
      const second = openSessionIndex(d)!;
      expect(second).not.toBeNull();
      expect(second.list().map((s) => s.id)).toEqual(["s1"]);
      second.close();
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

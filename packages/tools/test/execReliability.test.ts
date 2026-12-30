// Execution-reliability guards: staleness after observe (FileObservationStore),
// CRLF preservation.

import { describe, it, expect } from "vitest";
import { mkdtempSync, statSync, utimesSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileObservationStore, hashFileContent } from "@codepilot/workspace/fsObservation.js";
import { editFileTool, applyEdit } from "../src/editFile.js";
import { detectLineEnding } from "../src/editMatch.js";
import { writeFileTool } from "../src/writeFile.js";
import { readFileTool } from "../src/readFile.js";
import { notebookEditTool } from "../src/notebookEdit.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "cp-exec-rel-"));
}

/** Build a ToolContext backed by a real FileObservationStore. */
function ctxWith(dir: string, store: FileObservationStore): ToolContext {
  return {
    cwd: dir,
    artifact: async () => "art_test",
    readArtifact: async () => "",
    observeFile: (p, s, h, w) => store.observe(p, s, h, w),
    isUnchangedRead: (p, w, s) => store.isUnchangedRead(p, w, s),
    checkFileFresh: (p, s, h, opts) => store.checkFresh(p, s, h, opts),
    reobserveFile: (p, s, h) => store.reobserveAfterWrite(p, s, h),
  } as ToolContext;
}

describe("FileObservationStore (staleness guard)", () => {
  it("allows creating a new file (no prior observation needed)", () => {
    const store = new FileObservationStore();
    expect(store.checkFresh("/x/new.ts", null)).toEqual({ ok: true });
  });

  it("allows editing an unobserved existing file by default (context-match is the gate)", () => {
    const store = new FileObservationStore();
    expect(store.checkFresh("/x/a.ts", { mtimeMs: 1, size: 10 })).toEqual({
      ok: true,
    });
  });

  it("blocks unobserved existing files only when requireObserved is set", () => {
    const store = new FileObservationStore();
    const res = store.checkFresh("/x/a.ts", { mtimeMs: 1, size: 10 }, undefined, {
      requireObserved: true,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("unobserved");
  });

  it("allows editing an observed, unchanged file", () => {
    const store = new FileObservationStore();
    store.observe("/x/a.ts", { mtimeMs: 100, size: 10 });
    expect(store.checkFresh("/x/a.ts", { mtimeMs: 100, size: 10 })).toEqual({
      ok: true,
    });
  });

  it("blocks a stale edit (file changed since read)", () => {
    const store = new FileObservationStore();
    store.observe("/x/a.ts", { mtimeMs: 100, size: 10 });
    const res = store.checkFresh("/x/a.ts", { mtimeMs: 200, size: 12 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("stale");
  });

  it("allows a stale-looking edit when the content hash is unchanged (false mtime)", () => {
    const store = new FileObservationStore();
    const hash = hashFileContent(Buffer.from("const x = 1;\n", "utf-8"));
    // Observed with a content hash; mtime later jitters but size stays.
    store.observe("/x/a.ts", { mtimeMs: 100, size: 13 }, hash);
    // mtime moved (would be stale by mtime), but the current content hashes the
    // same → rescued to ok.
    expect(store.checkFresh("/x/a.ts", { mtimeMs: 500, size: 13 }, hash)).toEqual({ ok: true });
  });

  it("still blocks when the content hash actually differs", () => {
    const store = new FileObservationStore();
    const oldHash = hashFileContent(Buffer.from("const x = 1;\n", "utf-8"));
    const newHash = hashFileContent(Buffer.from("const x = 2;\n", "utf-8"));
    store.observe("/x/a.ts", { mtimeMs: 100, size: 13 }, oldHash);
    const res = store.checkFresh("/x/a.ts", { mtimeMs: 500, size: 13 }, newHash);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("stale");
  });

  it("keeps the mtime/size decision when no hash was recorded (older observation)", () => {
    const store = new FileObservationStore();
    // Observed without a content hash.
    store.observe("/x/a.ts", { mtimeMs: 100, size: 10 });
    // Even if a current hash is offered, there is nothing to compare against →
    // stale verdict stands.
    const res = store.checkFresh("/x/a.ts", { mtimeMs: 200, size: 10 }, "f:deadbeef");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("stale");
  });
});

describe("hashFileContent", () => {
  it("is stable for identical content and differs for changed content", () => {
    const a = hashFileContent(Buffer.from("hello world", "utf-8"));
    const b = hashFileContent(Buffer.from("hello world", "utf-8"));
    const c = hashFileContent(Buffer.from("hello worlD", "utf-8"));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("samples large files (size + head + tail) rather than hashing in full", () => {
    const big = Buffer.alloc(512 * 1024, 0x41); // 512 KiB of 'A'
    const h = hashFileContent(big);
    expect(h.startsWith("s:")).toBe(true);
    // A change only in the middle (between the sampled ends) is not detected —
    // the sampling is an intentional cost/coverage tradeoff for huge files.
    const middleChanged = Buffer.from(big);
    middleChanged[256 * 1024] = 0x42;
    expect(hashFileContent(middleChanged)).toBe(h);
    // A change within the head sample IS detected.
    const headChanged = Buffer.from(big);
    headChanged[0] = 0x42;
    expect(hashFileContent(headChanged)).not.toBe(h);
  });
});

describe("edit_file staleness guard (end to end)", () => {
  it("allows edit when search matches disk even if never read_file'd", async () => {
    const dir = tmp();
    const p = join(dir, "a.ts");
    writeFileSync(p, "const x = 1;\n");
    const store = new FileObservationStore();
    const res = await editFileTool.execute({ path: "a.ts", search: "const x = 1;", replace: "const x = 2;" }, ctxWith(dir, store));
    expect(res.isError).toBeUndefined();
    expect(readFileSync(p, "utf-8")).toBe("const x = 2;\n");
  });

  it("still fails when search does not match disk (wrong location)", async () => {
    const dir = tmp();
    const p = join(dir, "a.ts");
    writeFileSync(p, "const x = 1;\n");
    const store = new FileObservationStore();
    const res = await editFileTool.execute({ path: "a.ts", search: "const x = 999;", replace: "const x = 2;" }, ctxWith(dir, store));
    expect(res.isError).toBe(true);
    expect(readFileSync(p, "utf-8")).toBe("const x = 1;\n");
  });

  it("allows the edit after read_file observed it", async () => {
    const dir = tmp();
    const p = join(dir, "a.ts");
    writeFileSync(p, "const x = 1;\n");
    const store = new FileObservationStore();
    const ctx = ctxWith(dir, store);
    await readFileTool.execute({ path: "a.ts" }, ctx);
    const res = await editFileTool.execute({ path: "a.ts", search: "const x = 1;", replace: "const x = 2;" }, ctx);
    expect(res.isError).toBeUndefined();
    expect(readFileSync(p, "utf-8")).toBe("const x = 2;\n");
  });

  it("applies when search still matches after an external change (no stale gate)", async () => {
    const dir = tmp();
    const p = join(dir, "a.ts");
    writeFileSync(p, "const x = 1;\n");
    const store = new FileObservationStore();
    const ctx = ctxWith(dir, store);
    await readFileTool.execute({ path: "a.ts" }, ctx);
    // External append — search still unique against live disk → allow.
    writeFileSync(p, "const x = 1;\nconst y = 9;\n");
    const res = await editFileTool.execute({ path: "a.ts", search: "const x = 1;", replace: "const x = 2;" }, ctx);
    expect(res.isError).toBeUndefined();
    expect(readFileSync(p, "utf-8")).toBe("const x = 2;\nconst y = 9;\n");
  });

  it("fails on match miss after external change (match gate, not fs_guard)", async () => {
    const dir = tmp();
    const p = join(dir, "a.ts");
    writeFileSync(p, "const x = 1;\n");
    const store = new FileObservationStore();
    const ctx = ctxWith(dir, store);
    await readFileTool.execute({ path: "a.ts" }, ctx);
    writeFileSync(p, "const x = 99;\n");
    const res = await editFileTool.execute({ path: "a.ts", search: "const x = 1;", replace: "const x = 2;" }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content).not.toMatch(/fs_guard/);
    expect(readFileSync(p, "utf-8")).toBe("const x = 99;\n");
  });
});

describe("write_file overwrite guard", () => {
  it("allows creating a new file", async () => {
    const dir = tmp();
    const store = new FileObservationStore();
    const res = await writeFileTool.execute({ path: "new.ts", content: "x\n" }, ctxWith(dir, store));
    expect(res.isError).toBeUndefined();
  });

  it("allows overwriting an existing unread file", async () => {
    const dir = tmp();
    const p = join(dir, "a.ts");
    writeFileSync(p, "old\n");
    const store = new FileObservationStore();
    const res = await writeFileTool.execute({ path: "a.ts", content: "new\n" }, ctxWith(dir, store));
    expect(res.isError).toBeUndefined();
    expect(readFileSync(p, "utf-8")).toBe("new\n");
  });

  it("refuses overwriting an observed file that changed on disk since it was read", async () => {
    const dir = tmp();
    const p = join(dir, "a.ts");
    writeFileSync(p, "old\n");
    const store = new FileObservationStore();
    const ctx = ctxWith(dir, store);
    await readFileTool.execute({ path: "a.ts" }, ctx);
    writeFileSync(p, "external change\n");
    const res = await writeFileTool.execute({ path: "a.ts", content: "new\n" }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/changed on disk since you last read it/);
    expect(readFileSync(p, "utf-8")).toBe("external change\n");
  });

  it("allows overwrite after read_file observed the path", async () => {
    const dir = tmp();
    const p = join(dir, "a.ts");
    writeFileSync(p, "old\n");
    const store = new FileObservationStore();
    const ctx = ctxWith(dir, store);
    await readFileTool.execute({ path: "a.ts" }, ctx);
    const res = await writeFileTool.execute({ path: "a.ts", content: "new\n" }, ctx);
    expect(res.isError).toBeUndefined();
    expect(readFileSync(p, "utf-8")).toBe("new\n");
  });

  it("treats an identical overwrite as a no-op without requiring a read or rewriting disk", async () => {
    const dir = tmp();
    const p = join(dir, "same.ts");
    writeFileSync(p, "same\n");
    const old = new Date("2020-01-01T00:00:00Z");
    utimesSync(p, old, old);
    const before = statSync(p).mtimeMs;
    const res = await writeFileTool.execute({ path: "same.ts", content: "same\n" }, ctxWith(dir, new FileObservationStore()));
    expect(res.isError).toBeUndefined();
    expect(res.content).toMatch(/no changes to apply/);
    expect(res.structuredContent).toMatchObject({ path: p, mode: "unchanged" });
    expect(statSync(p).mtimeMs).toBe(before);
    expect(readFileSync(p, "utf-8")).toBe("same\n");
  });

  it("treats a BOM-preserving identical overwrite as a no-op", async () => {
    const dir = tmp();
    const p = join(dir, "bom.txt");
    writeFileSync(p, "\uFEFFsame\n", "utf-8");
    const res = await writeFileTool.execute({ path: "bom.txt", content: "same\n" }, ctxWith(dir, new FileObservationStore()));
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toMatchObject({ mode: "unchanged" });
    expect(readFileSync(p, "utf-8")).toBe("\uFEFFsame\n");
  });

  it("matches file observations across Windows path casing", async () => {
    if (process.platform !== "win32") return;
    const dir = tmp();
    const p = join(dir, "CaseFile.ts");
    writeFileSync(p, "old\n");
    const ctx = ctxWith(dir, new FileObservationStore());
    await readFileTool.execute({ path: "CaseFile.ts" }, ctx);
    const res = await writeFileTool.execute({ path: "casefile.TS", content: "new\n" }, ctx);
    expect(res.isError).toBeUndefined();
    expect(readFileSync(p, "utf-8")).toBe("new\n");
  });

  it("allows an overwrite when only mtime moved but content is identical (lazy reader)", async () => {
    const dir = tmp();
    const p = join(dir, "a.ts");
    writeFileSync(p, "old\n");
    const store = new FileObservationStore();
    const ctx = ctxWith(dir, store);
    await readFileTool.execute({ path: "a.ts" }, ctx);
    // Identical bytes, future mtime → mtime gate would flag stale; the lazy
    // content read rescues it and the overwrite proceeds.
    const future = new Date(Date.now() + 60_000);
    writeFileSync(p, "old\n");
    const { utimesSync } = await import("node:fs");
    utimesSync(p, future, future);
    const res = await writeFileTool.execute({ path: "a.ts", content: "new\n" }, ctx);
    expect(res.isError).toBeUndefined();
    expect(readFileSync(p, "utf-8")).toBe("new\n");
  });
});

describe("notebook_edit requireObserved + staleness guard", () => {
  const nb = (cells: number) =>
    `${JSON.stringify({
      cells: Array.from({ length: cells }, (_, i) => ({
        cell_type: "code",
        id: `c${i}`,
        source: [`x = ${i}\n`],
        metadata: {},
        outputs: [],
        execution_count: null,
      })),
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    })}\n`;

  it("refuses to edit a notebook never read this session (index edits are the most memory-dependent)", async () => {
    const dir = tmp();
    const p = join(dir, "n.ipynb");
    writeFileSync(p, nb(2));
    const store = new FileObservationStore();
    const res = await notebookEditTool.execute(
      {
        notebook_path: "n.ipynb",
        cell_index: 0,
        edit_mode: "replace",
        new_source: "x = 99",
      },
      ctxWith(dir, store),
    );
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/not read it in this session/);
    expect(readFileSync(p, "utf-8")).toBe(nb(2)); // untouched
  });

  it("allows the edit after read_file observed it", async () => {
    const dir = tmp();
    const p = join(dir, "n.ipynb");
    writeFileSync(p, nb(2));
    const store = new FileObservationStore();
    const ctx = ctxWith(dir, store);
    await readFileTool.execute({ path: "n.ipynb" }, ctx);
    const res = await notebookEditTool.execute(
      {
        notebook_path: "n.ipynb",
        cell_index: 0,
        edit_mode: "replace",
        new_source: "x = 99",
      },
      ctx,
    );
    expect(res.isError).toBeFalsy();
    expect(readFileSync(p, "utf-8")).toMatch(/x = 99/);
  });

  it("blocks a stale edit when the notebook changed after read", async () => {
    const dir = tmp();
    const p = join(dir, "n.ipynb");
    writeFileSync(p, nb(2));
    const store = new FileObservationStore();
    const ctx = ctxWith(dir, store);
    await readFileTool.execute({ path: "n.ipynb" }, ctx);
    // External change: a cell was inserted/removed, so cell_index now points
    // at a different cell than the one the agent saw.
    writeFileSync(p, nb(3));
    const res = await notebookEditTool.execute({ notebook_path: "n.ipynb", cell_index: 0, edit_mode: "delete" }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/changed on disk/);
  });

  it("re-observes after its own write so a second edit in the same session is not stale", async () => {
    const dir = tmp();
    const p = join(dir, "n.ipynb");
    writeFileSync(p, nb(2));
    const store = new FileObservationStore();
    const ctx = ctxWith(dir, store);
    await readFileTool.execute({ path: "n.ipynb" }, ctx);
    const first = await notebookEditTool.execute(
      {
        notebook_path: "n.ipynb",
        cell_index: 0,
        edit_mode: "replace",
        new_source: "x = 11",
      },
      ctx,
    );
    expect(first.isError).toBeFalsy();
    const second = await notebookEditTool.execute(
      {
        notebook_path: "n.ipynb",
        cell_index: 1,
        edit_mode: "replace",
        new_source: "x = 22",
      },
      ctx,
    );
    expect(second.isError).toBeFalsy();
    expect(readFileSync(p, "utf-8")).toMatch(/x = 22/);
  });
});

describe("CRLF preservation (G3)", () => {
  it("detectLineEnding picks the dominant ending", () => {
    expect(detectLineEnding("a\r\nb\r\nc")).toBe("\r\n");
    expect(detectLineEnding("a\nb\nc")).toBe("\n");
  });

  it("edit_file keeps CRLF line endings on write", async () => {
    const dir = tmp();
    const p = join(dir, "crlf.txt");
    writeFileSync(p, "alpha\r\nbeta\r\ngamma\r\n");
    const store = new FileObservationStore();
    const ctx = ctxWith(dir, store);
    await readFileTool.execute({ path: "crlf.txt" }, ctx);
    const res = await editFileTool.execute({ path: "crlf.txt", search: "beta", replace: "BETA" }, ctx);
    expect(res.isError).toBeUndefined();
    const out = readFileSync(p, "utf-8");
    expect(out).toBe("alpha\r\nBETA\r\ngamma\r\n");
    expect(out.includes("\r\n")).toBe(true);
  });

  it("applyEdit itself normalises to \\n (restore happens in the tool)", () => {
    const r = applyEdit("a\r\nb\r\n", { search: "b", replace: "B" });
    expect(r.ok).toBe(true);
  });
});

describe("UTF-8 BOM preservation", () => {
  it("edit_file keeps a leading BOM when the model search omits it", async () => {
    const dir = tmp();
    const p = join(dir, "bom.txt");
    writeFileSync(p, "\uFEFFhello world\n", "utf-8");
    const store = new FileObservationStore();
    const ctx = ctxWith(dir, store);
    await readFileTool.execute({ path: "bom.txt" }, ctx);
    const res = await editFileTool.execute({ path: "bom.txt", search: "hello", replace: "hi" }, ctx);
    expect(res.isError).toBeUndefined();
    const raw = readFileSync(p);
    expect(raw[0]).toBe(0xef);
    expect(raw[1]).toBe(0xbb);
    expect(raw[2]).toBe(0xbf);
    expect(raw.toString("utf-8")).toBe("\uFEFFhi world\n");
  });

  it("write_file overwrite restores BOM from the prior file", async () => {
    const dir = tmp();
    const p = join(dir, "bom.txt");
    writeFileSync(p, "\uFEFFold\n", "utf-8");
    const store = new FileObservationStore();
    const ctx = ctxWith(dir, store);
    await readFileTool.execute({ path: "bom.txt" }, ctx);
    const res = await writeFileTool.execute({ path: "bom.txt", content: "new\n" }, ctx);
    expect(res.isError).toBeUndefined();
    expect(readFileSync(p, "utf-8")).toBe("\uFEFFnew\n");
  });
});

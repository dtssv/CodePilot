// Published artifacts: store CRUD and validation, atomic bundle replacement,
// path normalization, per-project listing, and the agent tool surface.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactError, ArtifactStore, artifactViewPath, normalizeArtifactPath } from "@codepilot/workspace/publishables.js";
import { artifactCreateTool, artifactDeleteTool, artifactListTool, artifactUpdateTool } from "../src/artifact.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function store(): ArtifactStore {
  const root = mkdtempSync(join(tmpdir(), "cp-art-"));
  dirs.push(root);
  return new ArtifactStore({ root });
}

describe("path normalization", () => {
  it("accepts plain relative paths and normalizes separators", () => {
    expect(normalizeArtifactPath("index.html")).toBe("index.html");
    expect(normalizeArtifactPath("assets\\app.js")).toBe("assets/app.js");
    expect(normalizeArtifactPath("./style.css")).toBe("style.css");
  });
  it("rejects traversal, absolute-ish and empty paths", () => {
    for (const bad of ["../x", "a/../b", "/etc/passwd", "", "a//b", "."]) {
      expect(() => normalizeArtifactPath(bad)).toThrow(ArtifactError);
    }
  });
});

describe("ArtifactStore", () => {
  it("creates with entry auto-resolution and lists newest first", async () => {
    const s = store();
    const a = await s.create({
      title: "Page",
      files: { "index.html": "<h1>hi</h1>", "assets/app.js": "1" },
      cwd: "/p",
    });
    expect(a.entry).toBe("index.html");
    expect(a.id).toMatch(/^art_/);
    const b = await s.create({
      title: "Doc",
      files: { "index.md": "# hi" },
      cwd: "/p",
    });
    expect(b.entry).toBe("index.md");
    const sole = await s.create({
      title: "One",
      files: { "only.txt": "x" },
      cwd: "/p",
    });
    expect(sole.entry).toBe("only.txt");
    const list = await s.list({ cwd: "/p" });
    expect(list.map((i) => i.title)).toEqual(["One", "Doc", "Page"]);
  });

  it("requires an entry for multi-file bundles without index", async () => {
    const s = store();
    await expect(s.create({ title: "x", files: { "a.txt": "1", "b.txt": "2" } })).rejects.toThrow(/index\.html/);
    const ok = await s.create({
      title: "x",
      files: { "a.txt": "1", "b.txt": "2" },
      entry: "a.txt",
    });
    expect(ok.entry).toBe("a.txt");
  });

  it("rejects empty titles, empty file maps, missing entries and bad paths", async () => {
    const s = store();
    await expect(s.create({ title: "  ", files: { "index.html": "x" } })).rejects.toThrow(/title/);
    await expect(s.create({ title: "t", files: {} })).rejects.toThrow(/at least one file/);
    await expect(s.create({ title: "t", files: { "index.html": "x" }, entry: "gone.js" })).rejects.toThrow(/entry file not found/);
    await expect(s.create({ title: "t", files: { "../evil": "x" } })).rejects.toThrow(ArtifactError);
  });

  it("replaces the whole bundle at the same id and drops stale files", async () => {
    const s = store();
    const a = await s.create({
      title: "v1",
      files: { "index.html": "one", "old.js": "x" },
    });
    const updated = await s.update(a.id, {
      files: { "index.html": "two", "new.js": "y" },
    });
    expect(updated.id).toBe(a.id);
    expect(updated.title).toBe("v1");
    const files = await s.readFiles(a.id);
    expect(files).toEqual({ "index.html": "two", "new.js": "y" });
    expect(await s.fileFor(a.id, "old.js")).toBeNull();
    expect((await s.fileFor(a.id, "new.js"))?.mime).toBe("application/javascript; charset=utf-8");
  });

  it("serves the entry file with html mime when no subpath is given", async () => {
    const s = store();
    const a = await s.create({
      title: "x",
      files: { "index.html": "<h1/>", "assets/x.css": "body{}" },
    });
    expect((await s.fileFor(a.id))?.mime).toBe("text/html; charset=utf-8");
    expect((await s.fileFor(a.id, "assets/x.css"))?.mime).toBe("text/css; charset=utf-8");
    expect(await s.fileFor(a.id, "../etc")).toBeNull();
    expect(await s.fileFor("art_missing")).toBeNull();
  });

  it("scopes listing by cwd and session, tolerating corrupt sidecars", async () => {
    const s = store();
    await s.create({
      title: "a",
      files: { "index.html": "1" },
      cwd: "/one",
      sessionId: "s1",
    });
    await s.create({ title: "b", files: { "index.html": "1" }, cwd: "/two" });
    expect((await s.list({ cwd: "/one" })).map((i) => i.title)).toEqual(["a"]);
    expect((await s.list({ sessionId: "s1" })).map((i) => i.title)).toEqual(["a"]);
    expect(await s.list({ cwd: "/never" })).toEqual([]);
    expect((await s.list({})).length).toBe(2);
  });

  it("deletes bundle and metadata, erroring on unknown ids", async () => {
    const s = store();
    const a = await s.create({ title: "x", files: { "index.html": "1" } });
    await s.delete(a.id);
    expect(await s.info(a.id)).toBeNull();
    expect(await s.fileFor(a.id)).toBeNull();
    await expect(s.delete(a.id)).rejects.toThrow(/not found/);
  });

  it("view path is server-relative and id-encoded", () => {
    expect(artifactViewPath("art_abc")).toBe("/artifacts/art_abc/");
  });
});

function toolCtx(cwd: string, _store_root: string): ToolContext {
  return { cwd, sessionId: "sess-t" } as unknown as ToolContext;
}

describe("artifact tools", () => {
  function withStoreEnv<T>(root: string, fn: () => Promise<T>): Promise<T> {
    // Tools construct their own store; point them at the test root via env.
    const prev = process.env.CODEPILOT_HOME;
    // root passed to ArtifactStore is <home>/artifacts — so home is root/..
    const home = join(root, "home");
    process.env.CODEPILOT_HOME = home;
    return fn().finally(() => {
      if (prev === undefined) delete process.env.CODEPILOT_HOME;
      else process.env.CODEPILOT_HOME = prev;
    });
  }

  function envRoot(): string {
    const root = mkdtempSync(join(tmpdir(), "cp-arttool-"));
    dirs.push(root);
    return root;
  }

  it("creates, updates, lists and deletes through the tool surface", async () => {
    const root = envRoot();
    await withStoreEnv(root, async () => {
      const ctx = toolCtx("/proj", root);
      const created = await artifactCreateTool.execute(
        {
          title: "Dashboard",
          files: { "index.html": "<h1>v1</h1>", "app.js": "x" },
        },
        ctx,
      );
      expect(created.isError).toBeFalsy();
      expect(created.content).toMatch(/Published "Dashboard"/);
      const id = created.content.match(/id (art_\w+)/)![1]!;
      expect(created.content).toContain(`/artifacts/${id}/`);

      const listed = await artifactListTool.execute({}, ctx);
      expect(listed.content).toContain("Dashboard");
      expect(listed.content).toContain(id);

      const updated = await artifactUpdateTool.execute({ id, files: { "index.html": "<h1>v2</h1>" } }, ctx);
      expect(updated.isError).toBeFalsy();
      expect(updated.content).toContain("/artifacts/");

      const del = await artifactDeleteTool.execute({ id }, ctx);
      expect(del.isError).toBeFalsy();
      const after = await artifactListTool.execute({}, ctx);
      expect(after.content).toMatch(/No artifacts/);
    });
  });

  it("scopes the default listing to the current project cwd", async () => {
    const root = envRoot();
    await withStoreEnv(root, async () => {
      const ctxA = toolCtx("/projA", root);
      const ctxB = toolCtx("/projB", root);
      await artifactCreateTool.execute({ title: "A", files: { "index.html": "1" } }, ctxA);
      expect((await artifactListTool.execute({}, ctxB)).content).toMatch(/No artifacts/);
      expect((await artifactListTool.execute({ all_projects: true }, ctxB)).content).toContain('"A"');
    });
  });

  it("returns honest errors for invalid input instead of throwing", async () => {
    const root = envRoot();
    await withStoreEnv(root, async () => {
      const ctx = toolCtx("/proj", root);
      const bad = await artifactCreateTool.execute({ title: "", files: { "index.html": "x" } }, ctx);
      expect(bad.isError).toBe(true);
      expect(bad.content).toMatch(/title/);
      const missing = await artifactUpdateTool.execute({ id: "art_nope", files: { "index.html": "x" } }, ctx);
      expect(missing.isError).toBe(true);
      expect(missing.content).toMatch(/not found/);
    });
  });
});

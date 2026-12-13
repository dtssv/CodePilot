// Append write-through: a direct O_APPEND write follows the path whatever it
// resolves to at write time, so a symlink/hardlink inside the workspace becomes
// a write primitive against the outside victim inode. The atomic-rewrite append
// must leave victim bytes untouched in every shape.

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync, linkSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { writeFileTool } from "@codepilot/tools/write_file.js";

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const c of cleanups) c();
});

function setup() {
  const base = mkdtempSync(join(tmpdir(), "cp-wfa-"));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const ws = join(base, "ws");
  mkdirSync(ws);
  const victim = join(base, "victim.txt");
  writeFileSync(victim, "victim-original");
  return { base, ws, victim };
}

function ctxFor(cwd: string) {
  return {
    cwd,
    sessionId: "t",
    touchedFiles: new Set<string>(),
    readFiles: new Set<string>(),
    policy: { mode: "workspace-write", writableRoots: [cwd], protectedSubpaths: [], controlPaths: [], networkPolicy: { mode: "full" }, tmpWrite: "host", fallback: "allow-unsandboxed" },
  } as never;
}

describe("append write-through immunity", () => {
  it("append through a symlink never writes the victim file", async () => {
    const { ws, victim } = setup();
    const link = join(ws, "link.txt");
    symlinkSync(victim, link);
    const res = await writeFileTool.execute(
      { path: "link.txt", content: "-appended", append: true },
      ctxFor(ws),
    );
    void res;
    // Victim bytes unchanged — the write-through shape is closed.
    expect(readFileSync(victim, "utf-8")).toBe("victim-original");
  });

  it("append through a hardlink never writes the victim inode", async () => {
    const { ws, victim } = setup();
    const link = join(ws, "hard.txt");
    linkSync(victim, link);
    await writeFileTool.execute(
      { path: "hard.txt", content: "-appended", append: true },
      ctxFor(ws),
    );
    expect(readFileSync(victim, "utf-8")).toBe("victim-original");
    // Non-vacuity: the append itself really happened at the workspace path,
    // as a fresh inode decoupled from the victim.
    expect(readFileSync(link, "utf-8")).toBe("victim-original-appended");
    expect(lstatSync(link).nlink).toBe(1);
  });

  it("append through an inside-workspace symlink produces correct content", async () => {
    const { ws } = setup();
    writeFileSync(join(ws, "real.txt"), "base\n");
    symlinkSync(join(ws, "real.txt"), join(ws, "sym.txt"));
    await writeFileTool.execute(
      { path: "sym.txt", content: "more\n", append: true },
      ctxFor(ws),
    );
    // Same semantics as overwrite: the path ends up holding the full intended
    // content — no write-through ambiguity, no partial states.
    expect(readFileSync(join(ws, "sym.txt"), "utf-8")).toBe("base\nmore\n");
  });

  it("append to a normal file keeps correct bytes", async () => {
    const { ws } = setup();
    writeFileSync(join(ws, "log.txt"), "line1\n");
    await writeFileTool.execute(
      { path: "log.txt", content: "line2\n", append: true },
      ctxFor(ws),
    );
    expect(readFileSync(join(ws, "log.txt"), "utf-8")).toBe("line1\nline2\n");
  });

  it("append to a missing file creates it", async () => {
    const { ws } = setup();
    await writeFileTool.execute(
      { path: "new.txt", content: "fresh\n", append: true },
      ctxFor(ws),
    );
    expect(readFileSync(join(ws, "new.txt"), "utf-8")).toBe("fresh\n");
  });

  it("counterfactual: a direct O_APPEND write DOES write through the symlink", async () => {
    const { ws, victim } = setup();
    const link = join(ws, "cf.txt");
    symlinkSync(victim, link);
    const { writeFileSync: wfs } = await import("node:fs");
    wfs(link, "-pwned", { flag: "a" });
    expect(readFileSync(victim, "utf-8")).toContain("-pwned");
  });
});

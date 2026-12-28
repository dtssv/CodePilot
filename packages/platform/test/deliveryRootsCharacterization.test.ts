// Leaf-ownership characterization for delivery-root extraction.
// Security shape: extraction feeds writable-root auto-grants, so both lanes
// matter — prose false positives must not widen the writable surface, and
// genuine roots must never be silently dropped.
import { rmSync } from "node:fs";
import { afterEach, describe, expect, test } from "vitest";
import { resolve } from "node:path";
import { isLikelySpuriousWritablePath, filterSpuriousWritablePaths, rootFromPathToken, normalizeRoot } from "../src/deliveryRoots.js";
import { pathsFromPatchHeaders } from "../src/patchPaths.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("pathsFromPatchHeaders — patch path extraction", () => {
  test("apply_patch headers yield exactly the named paths in order", () => {
    const patch = [
      "*** Add File: src/new.ts",
      "+created line",
      "*** Update File: src/existing.ts",
      "@@ context",
      "-removed",
      "+added",
      "*** Delete File: src/gone.ts",
      "*** Move to: src/renamed.ts",
    ].join("\n");
    const paths = pathsFromPatchHeaders(patch);
    expect(paths).toEqual(["src/new.ts", "src/existing.ts", "src/gone.ts", "src/renamed.ts"]);
    // Hunk bodies and context never leak in.
    expect(paths.some((p) => p.includes("@@") || p.includes("removed"))).toBe(false);
  });

  test("unified-diff headers are NOT this format — they yield nothing", () => {
    expect(pathsFromPatchHeaders("--- a/src/foo.ts\n+++ b/src/foo.ts")).toEqual([]);
  });

  test("an empty or headerless patch yields nothing", () => {
    expect(pathsFromPatchHeaders("")).toEqual([]);
    expect(pathsFromPatchHeaders("ordinary prose\nno headers here")).toEqual([]);
  });
});

describe("delivery roots — spurious vs genuine classification", () => {
  test("the session cwd itself is never spurious", () => {
    expect(isLikelySpuriousWritablePath("/work/proj", "/work/proj")).toBe(false);
  });

  test("prose slash-joins that never existed on disk are spurious", () => {
    expect(isLikelySpuriousWritablePath("/attempt/claim-nothing-real-zz", "/work/proj")).toBe(true);
  });

  test("real mounts and genuine roots survive even when multi-segment and missing", () => {
    // /tmp exists — single-segment but not prose — stays.
    expect(isLikelySpuriousWritablePath("/tmp", "/work/proj")).toBe(false);
    // Operators may pre-declare writable roots that do not exist yet — as long
    // as no segment is prose, a missing path is NOT dropped.
    expect(isLikelySpuriousWritablePath("/work/future-output", "/work/proj")).toBe(false);
  });

  test("filterSpuriousWritablePaths keeps the cwd and genuine roots, drops prose", () => {
    const out = filterSpuriousWritablePaths(["/work/proj", "/tmp", "/plan"], "/work/proj");
    expect(out).toContain("/work/proj");
    expect(out).toContain("/tmp");
    expect(out).not.toContain("/plan");
  });
});

describe("rootFromPathToken / normalizeRoot — canonicalization", () => {
  test("trailing-slash and extension-less tokens resolve to themselves; file tokens to their dirname", () => {
    const dir = resolve("/work/proj");
    expect(rootFromPathToken("/work/proj/", "/x")).toBe(dir);
    expect(rootFromPathToken("/work/proj/dir", "/x")).toBe(resolve(dir, "dir"));
    expect(rootFromPathToken("/work/proj/file.txt", "/x")).toBe(dir);
  });

  test("urls and empty tokens yield null — never a writable root", () => {
    expect(rootFromPathToken("https://example.com/x", "/work")).toBeNull();
    expect(rootFromPathToken("", "/work")).toBeNull();
  });

  test("relative tokens resolve against cwd; trailing punctuation is stripped", () => {
    const cwd = resolve("/work/proj");
    expect(rootFromPathToken("out/results.txt", cwd)).toBe(resolve(cwd, "out"));
    expect(rootFromPathToken("/work/proj/file.txt.", "/x")).toBe(cwd);
  });

  test("normalizeRoot strips trailing separators but preserves the filesystem root", () => {
    expect(normalizeRoot(`${resolve("/work/proj")}/`)).toBe(resolve("/work/proj"));
    expect(normalizeRoot("/")).toBe(resolve("/"));
  });
});

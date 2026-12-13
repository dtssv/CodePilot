// The codemode store carries per-write causality so a point-fork can
// reconstruct the store as it stood at the transcript cutoff: post-cutoff
// writes drop, post-cutoff deletes restore or drop by the value's own age.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyCodeModeStoreWrites,
  projectStoreAtCutoff,
  readCausalStore,
  readCodeModeStore,
} from "@codepilot/tools/codeModeStore.js";

describe("causal codemode store", () => {
  it("ordinals increment per execution and entries carry their write ordinal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cmsc-"));
    await applyCodeModeStoreWrites(dir, "s1", { a: 1 }, []); // execution 1
    await applyCodeModeStoreWrites(dir, "s1", {}, []); // execution 2: no writes
    await applyCodeModeStoreWrites(dir, "s1", { b: 2 }, []); // execution 3
    const causal = await readCausalStore(dir, "s1");
    expect(causal.seq).toBe(3);
    expect(causal.entries.a!.w).toBe(1);
    expect(causal.entries.b!.w).toBe(3);
    expect(await readCodeModeStore(dir, "s1")).toEqual({ a: 1, b: 2 });
  });

  it("projection at cutoff drops post-cutoff writes and keeps earlier state", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cmsc-"));
    await applyCodeModeStoreWrites(dir, "s1", { a: 1 }, []);
    await applyCodeModeStoreWrites(dir, "s1", { a: 2, b: 9 }, []);
    const causal = await readCausalStore(dir, "s1");
    expect(projectStoreAtCutoff(causal, 1)).toEqual({ a: 1 });
    expect(projectStoreAtCutoff(causal, 2)).toEqual({ a: 2, b: 9 });
    expect(projectStoreAtCutoff(causal, 0)).toEqual({});
  });

  it("post-cutoff delete restores the value when the value predates the cutoff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cmsc-"));
    await applyCodeModeStoreWrites(dir, "s1", { a: 1 }, []); // w=1
    await applyCodeModeStoreWrites(dir, "s1", {}, ["a"]); // delete at w=2
    const causal = await readCausalStore(dir, "s1");
    expect(await readCodeModeStore(dir, "s1")).toEqual({});
    // Cutoff before the delete: `a` lives with its pre-delete value.
    expect(projectStoreAtCutoff(causal, 1)).toEqual({ a: 1 });
    // Cutoff at/after the delete: `a` is gone.
    expect(projectStoreAtCutoff(causal, 2)).toEqual({});
  });

  it("post-cutoff delete of a post-cutoff write drops the key entirely", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cmsc-"));
    await applyCodeModeStoreWrites(dir, "s1", { x: 1 }, []); // w=1 (before cutoff)
    await applyCodeModeStoreWrites(dir, "s1", { y: 2 }, []); // w=2 (after cutoff)
    await applyCodeModeStoreWrites(dir, "s1", {}, ["y"]); // delete y at w=3
    const causal = await readCausalStore(dir, "s1");
    // At cutoff 1: y never existed — must not resurrect.
    expect(projectStoreAtCutoff(causal, 1)).toEqual({ x: 1 });
  });

  it("legacy flat snapshots read as ordinal zero — always retained", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cmsc-"));
    const { writeFileSync, mkdirSync } = await import("node:fs");
    const { dirname } = await import("node:path");
    const { codeModeStorePath } = await import("@codepilot/tools/codeModeStore.js");
    const p = codeModeStorePath(dir, "legacy");
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify({ old: "value" }));
    const causal = await readCausalStore(dir, "legacy");
    expect(causal.entries.old!.w).toBe(0);
    expect(projectStoreAtCutoff(causal, 0)).toEqual({ old: "value" });
  });
});

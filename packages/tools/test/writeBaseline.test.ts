import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertWriteBaseline,
  captureWriteBaseline,
} from "@codepilot/tools/writeBaseline.js";

describe("writeBaseline", () => {
  it("passes when disk is unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-baseline-"));
    const p = join(dir, "a.txt");
    writeFileSync(p, "hello\n");
    const baseline = await captureWriteBaseline(p);
    await new Promise((r) => setTimeout(r, 5));
    expect(await assertWriteBaseline(p, baseline)).toEqual({ ok: true });
  });

  it("passes when mtime moves but bytes are identical", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-baseline-"));
    const p = join(dir, "a.txt");
    writeFileSync(p, "same\n");
    const baseline = await captureWriteBaseline(p);
    await new Promise((r) => setTimeout(r, 5));
    writeFileSync(p, "same\n");
    expect(await assertWriteBaseline(p, baseline)).toEqual({ ok: true });
  });

  it("fails closed when bytes diverge", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-baseline-"));
    const p = join(dir, "a.txt");
    writeFileSync(p, "before\n");
    const baseline = await captureWriteBaseline(p);
    await new Promise((r) => setTimeout(r, 5));
    writeFileSync(p, "after\n");
    const check = await assertWriteBaseline(p, baseline);
    expect(check.ok).toBe(false);
    if (check.ok) return;
    expect(check.message).toMatch(/FILE_UNEXPECTEDLY_MODIFIED/);
    expect(check.currentRaw).toBe("after\n");
  });
});

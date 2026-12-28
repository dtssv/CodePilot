// Layered instruction budget: whole outer layers drop before any byte-cutting.
// A mid-layer scissor cut leaves half-sentences the model cannot interpret;
// a dropped layer is a coherent document whose absence is honestly explained
// in the marker. Only the nearest layer may ever be byte-truncated — when it
// alone exceeds the budget, there is nothing left to drop.

import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readProjectInstructions } from "@codepilot/memory/memory.js";

function initRepo(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });
}

function setup(): { root: string; nested: string } {
  // Canonicalize the temp root the same way instruction discovery does
  // (realpathSync.native expands Windows 8.3 temp paths like RUNNER~1).
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "mem-layered-"));
  initRepo(root);
  const nested = join(root, "pkg", "sub");
  mkdirSync(nested, { recursive: true });
  return { root, nested };
}

describe("layered instruction budget", () => {
  it("drops the outermost layer whole before cutting anything", async () => {
    const { root, nested } = setup();
    writeFileSync(join(root, "AGENTS.md"), `OUTER-${"o".repeat(600)}`, "utf-8");
    writeFileSync(join(nested, "AGENTS.md"), `INNER-${"i".repeat(600)}`, "utf-8");

    // Budget fits the inner layer but not both.
    const out = await readProjectInstructions(nested, { maxBytes: 800 });
    expect(out).toContain("INNER-");
    expect(out).not.toContain("OUTER-");
    expect(out).toMatch(/1 outer instruction layer\(s\) omitted for budget/);
    expect(out).toContain(join(root, "AGENTS.md"));
    // No byte-truncation happened: nothing was scissored mid-layer.
    expect(out).not.toMatch(/instructions truncated at/);
    rmSync(root, { recursive: true, force: true });
  });

  it("cascades drops outermost-in until the remainder fits", async () => {
    const { root, nested } = setup();
    const mid = join(root, "pkg");
    writeFileSync(join(root, "AGENTS.md"), `ROOT-${"r".repeat(1000)}`, "utf-8");
    writeFileSync(join(mid, "AGENTS.md"), `MID-${"m".repeat(1000)}`, "utf-8");
    writeFileSync(join(nested, "AGENTS.md"), `NEST-${"n".repeat(1000)}`, "utf-8");

    // Each layer ≈1070 bytes incl. the <!-- from --> marker; two fit (~2145+sep),
    // three (~3220) do not.
    const out = await readProjectInstructions(nested, { maxBytes: 2500 });
    expect(out).toContain("NEST-");
    expect(out).toContain("MID-");
    expect(out).not.toContain("ROOT-");
    expect(out).toMatch(/1 outer instruction layer\(s\) omitted/);
    rmSync(root, { recursive: true, force: true });
  });

  it("the nearest layer is never dropped — oversized alone means byte-truncation", async () => {
    const { root, nested } = setup();
    writeFileSync(join(root, "AGENTS.md"), `OUTER-${"o".repeat(200)}`, "utf-8");
    writeFileSync(join(nested, "AGENTS.md"), `INNER-${"i".repeat(5000)}`, "utf-8");

    const out = await readProjectInstructions(nested, { maxBytes: 1000 });
    // Outer dropped first…
    expect(out).not.toContain("OUTER-");
    // …but the inner layer itself still exceeds budget → byte-truncated, never dropped.
    expect(out).toContain("INNER-");
    expect(out).toMatch(/instructions truncated at 1000 bytes/);
    expect(out).toMatch(/1 outer instruction layer\(s\) omitted/);
    expect(out).not.toContain("�");
    rmSync(root, { recursive: true, force: true });
  });

  it("under budget keeps every layer with no notes", async () => {
    const { root, nested } = setup();
    writeFileSync(join(root, "AGENTS.md"), "outer short", "utf-8");
    writeFileSync(join(nested, "AGENTS.md"), "inner short", "utf-8");
    const out = await readProjectInstructions(nested, { maxBytes: 32 * 1024 });
    expect(out).toContain("outer short");
    expect(out).toContain("inner short");
    expect(out).not.toContain("omitted for budget");
    expect(out).not.toContain("truncated");
    rmSync(root, { recursive: true, force: true });
  });
});

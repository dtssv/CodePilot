// read_artifact visual-line paging: every byte of a spilled artifact must be
// reachable through startLine/maxLines — including single-line minified/JSON
// blobs whose one logical line is far wider than the inline line cap. Before
// visual-line addressing, such a line was hard-truncated at 2000 chars with
// no continuation path: the rest of the line was unreachable forever.

import { describe, expect, it } from "vitest";
import type { ToolContext } from "@codepilot/toolkernel/types.js";
import { chunkVisualLines, countVisualLines, ARTIFACT_LINE_WRAP_CHARS } from "@codepilot/toolkernel/spill.js";
import { readArtifactTool } from "../src/read_artifact.js";

function ctxWith(text: string): ToolContext {
  return {
    cwd: "/tmp",
    async readArtifact() {
      return text;
    },
  } as unknown as ToolContext;
}

async function read(text: string, input: { startLine?: number; maxLines?: number } = {}) {
  const r = await readArtifactTool.execute({ ref: "art_0", ...input }, ctxWith(text));
  return typeof r.content === "string" ? r.content : "";
}

/** Body without the trailing "[truncated …]" continuation note. */
function bodyOnly(page: string): string {
  const idx = page.indexOf("\n\n[truncated");
  return idx >= 0 ? page.slice(0, idx) : page;
}

describe("read_artifact visual-line paging", () => {
  it("a single minified mega-line is pageable end-to-end, not truncated away", async () => {
    // One logical line of 5000 chars — the shape that previously lost
    // everything past char 2000 with no way to seek within the line.
    const blob = "x".repeat(5000);
    const page0 = bodyOnly(await read(blob, { startLine: 0, maxLines: 1 }));
    expect(page0).toBe("x".repeat(ARTIFACT_LINE_WRAP_CHARS));
    expect(page0).not.toContain("chars truncated");

    const page1 = bodyOnly(await read(blob, { startLine: 1, maxLines: 1 }));
    expect(page1).toBe("x".repeat(ARTIFACT_LINE_WRAP_CHARS));

    const page2 = bodyOnly(await read(blob, { startLine: 2, maxLines: 1 }));
    expect(page2).toBe("x".repeat(5000 - 2 * ARTIFACT_LINE_WRAP_CHARS));

    // The wrap chunks concatenated reconstruct the original line exactly.
    expect(page0 + page1 + page2).toBe(blob);
  });

  it("distinct content survives paging through a long line in order", async () => {
    // Sentries prove ordering: each wrap chunk carries its own slice.
    const blob = "A".repeat(1500) + "B".repeat(1500) + "C".repeat(1500);
    const all = await read(blob, { startLine: 0, maxLines: 10 });
    const lines = all.split("\n");
    expect(lines[0]).toBe("A".repeat(1500) + "B".repeat(500));
    expect(lines[1]).toBe("B".repeat(1000) + "C".repeat(1000));
    expect(lines[2]).toBe("C".repeat(500));
  });

  it("mixed short and long lines share one consistent addressing space", async () => {
    const longLine = "y".repeat(ARTIFACT_LINE_WRAP_CHARS + 10);
    const text = `first\n${longLine}\nlast`;
    // Visual space: first(1) + longLine(2) + last(1) = 4 lines.
    expect(chunkVisualLines(text).length).toBe(4);
    expect(countVisualLines(text)).toBe(chunkVisualLines(text).length);
    const page = bodyOnly(await read(text, { startLine: 3, maxLines: 1 }));
    expect(page).toBe("last");
    const wrapped = bodyOnly(await read(text, { startLine: 2, maxLines: 1 }));
    expect(wrapped).toBe("y".repeat(10));
  });

  it("byte-budget continuation is exact — no overlap, no loss", async () => {
    // 40 visual lines of 1900 ASCII chars each: the 50KiB byte budget cuts
    // the window mid-way, and the continuation must resume at exactly the
    // first un-emitted line.
    const lines = Array.from({ length: 40 }, (_, i) => `${String(i).padStart(4, "0")}-` + "z".repeat(1900));
    const text = lines.join("\n");
    const page0 = await read(text, { startLine: 0, maxLines: 5000 });
    const m = page0.match(/next startLine=(\d+)/);
    expect(m).toBeTruthy();
    const next = Number(m![1]);
    expect(next).toBeGreaterThan(0);
    expect(next).toBeLessThan(40);
    // The emitted body ends exactly at the end of visual line `next - 1`.
    const emitted = page0.slice(0, page0.indexOf("\n\n["));
    expect(emitted.endsWith(lines[next - 1]!)).toBe(true);
    // And the continuation page starts exactly with line `next`.
    const page1 = bodyOnly(await read(text, { startLine: next, maxLines: 1 }));
    expect(page1).toBe(lines[next]!);
  });

  it("reports remaining lines in visual units when windowed", async () => {
    const text = Array.from({ length: 20 }, (_, i) => `line-${i}`).join("\n");
    const page = await read(text, { startLine: 0, maxLines: 5 });
    expect(page).toContain("15 more lines; next startLine=5");
  });

  it("the spill marker's total matches the navigable space for long-line content", () => {
    // The invariant the model relies on when planning slices: the count in
    // the spill marker IS the length of the array startLine indexes into.
    const content = `short\n${"q".repeat(10_000)}\nend\n`;
    expect(countVisualLines(content)).toBe(chunkVisualLines(content).length);
    // short(1) + 10000/2000=5 wrapped + end(1) + trailing empty(1) = 8.
    expect(countVisualLines(content)).toBe(8);
  });
});

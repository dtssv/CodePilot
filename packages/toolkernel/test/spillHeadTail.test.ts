// Unit tests for the shared artifact-spill helper. The tools that keep both
// ends of their output (bash, code_mode) rely on this single spill threshold +
// head+tail shape; this pins the helper's contract so they can't drift.
// (grep keeps a head-only render; web_fetch keeps its own head+tail view
// bounded by max_chars.)

import { describe, it, expect } from "vitest";
import { spillHeadTail, ARTIFACT_THRESHOLD } from "@codepilot/toolkernel/spill.js";
import type { ToolContext } from "@codepilot/toolkernel/types.js";

function captureCtx(): { ctx: ToolContext; store: Map<string, string> } {
  const store = new Map<string, string>();
  let n = 0;
  const ctx = {
    cwd: "/tmp",
    async artifact(blob: string | Uint8Array, _hint?: string) {
      const ref = `art_${n++}`;
      store.set(ref, String(blob));
      return ref;
    },
    async readArtifact() {
      return "";
    },
  } as unknown as ToolContext;
  return { ctx, store };
}

describe("spillHeadTail", () => {
  it("returns content verbatim and writes no artifact at/below the threshold", async () => {
    const { ctx, store } = captureCtx();
    const body = "x".repeat(ARTIFACT_THRESHOLD);
    const r = await spillHeadTail(ctx, body, "hint");
    expect(r.content).toBe(body);
    expect(r.artifactRef).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it("spills above the threshold, keeping a bounded head+tail with a gap marker", async () => {
    const { ctx, store } = captureCtx();
    const head = "H".repeat(100);
    const tail = "T".repeat(100);
    const middle = "m".repeat(ARTIFACT_THRESHOLD);
    const body = head + middle + tail;
    const r = await spillHeadTail(ctx, body, "hint", { head: 100, tail: 100 });
    expect(r.artifactRef).toBeTruthy();
    expect(store.get(r.artifactRef!)).toBe(body); // full body preserved in artifact
    expect(r.content.startsWith(head)).toBe(true);
    expect(r.content.endsWith(tail)).toBe(true);
    expect(r.content).toContain("chars omitted");
    expect(r.content).toContain(r.artifactRef!);
    expect(r.content.length).toBeLessThan(body.length);
  });

  it("snaps head/tail to line boundaries instead of cutting mid-line", async () => {
    const { ctx } = captureCtx();
    const line = "abcdefghij\n"; // 11 chars
    const body = line.repeat(Math.ceil((ARTIFACT_THRESHOLD + 50) / line.length));
    const r = await spillHeadTail(ctx, body, "hint", { head: 25, tail: 25 });
    expect(r.artifactRef).toBeTruthy();
    const [before] = r.content.split("[... ");
    expect(before!.endsWith("\n")).toBe(true);
    const after = r.content.slice(r.content.lastIndexOf("...]\n\n") + 6);
    expect(after.startsWith("abcdefghij\n") || after.length === 0).toBe(true);
  });

  it("marks the gap with line provenance in read_artifact's units", async () => {
    const { ctx } = captureCtx();
    // 900 newline-terminated lines sized to clearly exceed the threshold;
    // the middle hundreds are omitted. The marker must tell the model the
    // artifact's total line count in the same units read_artifact windows
    // over (split-length), plus how many lines the gap hides — chars alone
    // cannot plan a startLine slice.
    const body = Array.from({ length: 900 }, (_, i) => `line-${i}-padding-padding`).join("\n") + "\n";
    const r = await spillHeadTail(ctx, body, "hint", { head: 300, tail: 300 });
    expect(r.artifactRef).toBeTruthy();
    expect(body.length).toBeGreaterThan(ARTIFACT_THRESHOLD);
    const m = r.content.match(/\[\.\.\. ([\d,]+) chars omitted \(([\d,]+) lines\); full output in artifact \S+ \(([\d,]+) lines total\)/);
    expect(m).toBeTruthy();
    const omittedLines = Number(m![2].replace(/,/g, ""));
    const totalLines = Number(m![3].replace(/,/g, ""));
    expect(totalLines).toBe(901); // 900 lines + trailing-empty split element
    const headLines = r.content.slice(0, r.content.indexOf("\n\n[...")).split("\n").length - 1;
    const tailPart = r.content.slice(r.content.lastIndexOf("...]\n\n") + 6);
    const tailLines = tailPart.endsWith("\n") ? tailPart.split("\n").length - 1 : tailPart.split("\n").length;
    expect(headLines + omittedLines + tailLines).toBe(900);
  });

  it("reports total lines in visual units — long lines wrap into the navigable count", async () => {
    const { ctx } = captureCtx();
    // One 10,000-char logical line wraps into 5 visual lines in read_artifact's
    // addressing space; the marker's total must match or a startLine planned
    // from it lands outside the array the retrieval API windows over.
    const body = `intro\n${"q".repeat(10_000)}\noutro\n` + "pad\n".repeat(2_500);
    expect(body.length).toBeGreaterThan(ARTIFACT_THRESHOLD);
    const r = await spillHeadTail(ctx, body, "hint");
    expect(r.artifactRef).toBeTruthy();
    const m = r.content.match(/\(([\d,]+) lines total\)/);
    expect(m).toBeTruthy();
    const totalLines = Number(m![1].replace(/,/g, ""));
    // intro(1) + wrapped mega-line(5) + outro(1) + 2500 pad lines + trailing
    // empty split element(1).
    expect(totalLines).toBe(1 + 5 + 1 + 2_500 + 1);
  });

  it("default head+tail just over threshold is shorter than the original", async () => {
    const { ctx } = captureCtx();
    // Regression: when threshold == head+tail, a tiny overflow produced a
    // longer inline view (2000+marker+2000) than the input.
    const body = "x".repeat(ARTIFACT_THRESHOLD + 1);
    const r = await spillHeadTail(ctx, body, "hint");
    expect(r.artifactRef).toBeTruthy();
    expect(r.content.length).toBeLessThan(body.length);
    expect(r.content).toContain("chars omitted");
  });

  it("degenerate guard: when head+tail would cover the whole body, returns it verbatim with the ref", async () => {
    const { ctx, store } = captureCtx();
    // Over threshold so it spills, but head+tail windows exceed the length →
    // slicing would duplicate content, so the helper returns the full body.
    const body = "z".repeat(ARTIFACT_THRESHOLD + 10);
    const r = await spillHeadTail(ctx, body, "hint", {
      head: ARTIFACT_THRESHOLD,
      tail: ARTIFACT_THRESHOLD,
    });
    expect(r.artifactRef).toBeTruthy();
    expect(store.get(r.artifactRef!)).toBe(body);
    expect(r.content).toBe(body);
    expect(r.content).not.toContain("chars omitted");
  });
});

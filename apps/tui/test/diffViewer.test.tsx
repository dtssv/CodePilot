// biome-ignore-all lint/suspicious/noControlCharactersInRegex: matching ANSI key bytes is the purpose
import { EventEmitter } from "node:events";
import { parseGitDiffModels } from "@codepilot/ui-kit";
import { render } from "ink";
import React from "react";
import { describe, expect, it } from "vitest";

import { DiffViewer } from "../src/ui/DiffViewer.js";
import { parseGitDiff } from "../src/ui/diffParse.js";
import { buildDiffDisplayLines } from "../src/ui/diffViewerLines.js";

const MULTI = `diff --git a/src/old.ts b/src/new.ts
similarity index 80%
rename from src/old.ts
rename to src/new.ts
--- a/src/old.ts
+++ b/src/new.ts
@@ -1,2 +1,2 @@
-const name = "old";
+const name = "new";
 keep();
diff --git a/assets/logo.png b/assets/logo.png
index 1111111..2222222 100644
Binary files a/assets/logo.png and b/assets/logo.png differ
diff --git a/src/no-newline.ts b/src/no-newline.ts
--- a/src/no-newline.ts
+++ b/src/no-newline.ts
@@ -1 +1 @@
-export const x = 1;
\\ No newline at end of file
+export const x = 2;
\\ No newline at end of file
diff --git a/src/tail.ts b/src/tail.ts
--- a/src/tail.ts
+++ b/src/tail.ts
@@ -1,2 +1,2 @@
 line
-old tail
+new tail
`;

function largeDiff(lines: number): string {
  const body = Array.from({ length: lines }, (_, i) => `+line ${i} ${"x".repeat(8)}`).join("\n");
  return `diff --git a/big.txt b/big.txt\nnew file mode 100644\n--- /dev/null\n+++ b/big.txt\n@@ -0,0 +1,${lines} @@\n${body}\n`;
}

describe("diff viewer display lines", () => {
  const models = parseGitDiffModels(MULTI);

  it("renders unified and side-by-side rows with inline spans", () => {
    const rename = models[0]!;
    const unified = buildDiffDisplayLines(rename, "unified", 60);
    const split = buildDiffDisplayLines(rename, "side-by-side", 60);
    expect(unified.some((line) => line.cells[0]?.segments.some((s) => s.kind === "del"))).toBe(true);
    expect(unified.some((line) => line.cells[0]?.segments.some((s) => s.kind === "add"))).toBe(true);
    expect(split.some((line) => line.cells.length === 2 && line.cells[0]?.segments.some((s) => s.kind === "del"))).toBe(true);
    expect(split.some((line) => line.cells.length === 2 && line.cells[1]?.segments.some((s) => s.kind === "add"))).toBe(true);
    // The split row carries line numbers and the column separator in its text.
    expect(split.some((line) => line.text.includes("│"))).toBe(true);
    expect(split.map((line) => line.text.replace(/\s+$/, ""))).toMatchSnapshot();
    expect(unified.map((line) => line.text)).toMatchSnapshot();
  });

  it("snapshots binary, missing newline and rename metadata", () => {
    const binary = buildDiffDisplayLines(models[1]!, "unified", 60);
    const noNewline = buildDiffDisplayLines(models[2]!, "unified", 60);
    expect(binary.map((l) => l.text)).toMatchSnapshot();
    expect(noNewline.map((l) => l.text)).toMatchSnapshot();
    expect(models.map((m) => ({ path: m.path, oldPath: m.oldPath, tags: m.isRename, binary: m.binary, missingNewline: m.missingNewline }))).toMatchSnapshot();
  });

  it("handles a large file and summarizes its rendered window", () => {
    const section = parseGitDiff(largeDiff(4000))[0]!;
    expect(section.model.lines.length).toBe(4001);
    const lines = buildDiffDisplayLines(section.model, "unified", 60);
    expect(lines.length).toBe(4001);
    expect({ count: lines.length, head: lines.slice(0, 3).map((l) => l.text), tail: lines.slice(-3).map((l) => l.text) }).toMatchSnapshot();
    const split = buildDiffDisplayLines(section.model, "side-by-side", 60);
    expect(split.length).toBe(4001);
  });
});

function harness(el: React.ReactElement) {
  const out = Object.assign(new EventEmitter(), {
    columns: 100,
    rows: 30,
    isTTY: false,
    frames: [] as string[],
    write(chunk: string) {
      this.frames.push(chunk);
      return true;
    },
  });
  const queue: string[] = [];
  const input = Object.assign(new EventEmitter(), {
    isTTY: true,
    isRaw: false,
    setRawMode() {},
    setEncoding() {},
    ref() {},
    unref() {},
    read() {
      return queue.length > 0 ? queue.shift() : null;
    },
  });
  const app = render(el, {
    stdout: out as never,
    stdin: input as never,
    debug: true,
    patchConsole: false,
  });
  const press = (str: string) => {
    queue.push(str);
    input.emit("readable");
  };
  const frame = () => (out.frames.at(-1) ?? "").replace(/\u001b\[[0-9;]*m/g, "");
  return { app, press, frame };
}

async function tick(ms = 30): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

describe("DiffViewer overlay", () => {
  it.skipIf(!!process.env.CI)("navigates multiple files, toggles split view and scrolls a large file", async () => {
    const sections = parseGitDiff(`${MULTI}${largeDiff(120)}`);
    const h = harness(React.createElement(DiffViewer, { sections, width: 100, height: 20, branch: "main", onClose: () => {}, onAsk: () => {} }));
    await tick();
    expect(h.frame()).toContain("Working tree changes · main · 5 files");
    expect(h.frame()).toContain("src/old.ts → src/new.ts");

    h.press("\r");
    await tick();
    expect(h.frame()).toContain("Diff · src/old.ts → src/new.ts");
    expect(h.frame()).toContain("const name");

    h.press("s");
    await tick();
    expect(h.frame()).toContain("split");
    expect(h.frame()).toContain("│");
    expect(h.frame()).toContain("const name");

    h.press("]");
    await tick();
    expect(h.frame()).toContain("Diff · assets/logo.png");
    expect(h.frame()).toContain("binary file");

    h.press("]");
    await tick();
    expect(h.frame()).toContain("Diff · src/no-newline.ts");
    expect(h.frame()).toContain("No newline at end of file");

    h.press("[");
    await tick();
    expect(h.frame()).toContain("Diff · assets/logo.png");

    // Jump to the large file at the end and scroll to its bottom.
    for (let i = 0; i < 3; i++) {
      h.press("]");
      await tick();
    }
    expect(h.frame()).toContain("Diff · big.txt");
    expect(h.frame()).toContain("new");
    h.press("G");
    await tick();
    expect(h.frame()).toContain("line 119");
    h.press("g");
    await tick();
    expect(h.frame()).toContain("line 0");

    h.press("\u001B");
    await tick();
    expect(h.frame()).toContain("Working tree changes");
    h.app.unmount();
  });
});

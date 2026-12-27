// biome-ignore-all lint/suspicious/noControlCharactersInRegex: matching ANSI/control bytes is intentional
import { EventEmitter } from "node:events";
import { render } from "ink";
import React from "react";
import { describe, expect, it } from "vitest";
import { ConnectWizard } from "../src/ui/ConnectWizard.js";
import { textWidth } from "../src/ui/textWidth.js";

function renderText(el: React.ReactElement, columns = 100): string {
  const out = Object.assign(new EventEmitter(), {
    columns,
    rows: 30,
    isTTY: false,
    frames: [] as string[],
    write(chunk: string) {
      this.frames.push(chunk);
      return true;
    },
  });
  const app = render(el, {
    stdout: out as never,
    debug: true,
    patchConsole: false,
  });
  app.unmount();
  return (out.frames.at(-1) ?? "").replace(/\u001b\[[0-9;]*m/g, "");
}

describe("ConnectWizard vendor picker", () => {
  // The list must never emit a row wider than the terminal: a wrapped row
  // desyncs Ink's erase count and interleaves frames (overlapping-text case).
  it.skipIf(!!process.env.CI)("keeps every row within the terminal width", () => {
    const text = renderText(
      React.createElement(ConnectWizard, {
        existingIds: [],
        onDone: () => {},
      }),
    );
    const rows = text.split("\n").filter((l) => l.trim() !== "");
    for (const row of rows) {
      expect(textWidth(row)).toBeLessThanOrEqual(100);
    }
  });

  it.skipIf(!!process.env.CI)("windows long lists instead of printing all vendors", () => {
    const text = renderText(
      React.createElement(ConnectWizard, {
        existingIds: [],
        onDone: () => {},
      }),
    );
    expect(text).toContain("more");
    expect(text).toContain("OpenAI");
    // 23+ vendors would overflow a 30-row terminal without windowing.
    const rows = text.split("\n").filter((l) => l.trim() !== "");
    expect(rows.length).toBeLessThan(24);
  });

  it.skipIf(!!process.env.CI)("stays bounded at narrow widths", () => {
    const text = renderText(React.createElement(ConnectWizard, { existingIds: [], onDone: () => {} }), 60);
    const rows = text.split("\n").filter((l) => l.trim() !== "");
    for (const row of rows) {
      expect(textWidth(row)).toBeLessThanOrEqual(60);
    }
  });
});

// Composer history browse keyflow: Esc opens the queryless browser, arrows
// navigate, Enter refills (undoably), Esc-cancel restores the draft.
import { EventEmitter } from "node:events";
import { render } from "ink";
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { InputBox } from "../src/ui/InputBox.js";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function harness(el: React.ReactElement) {
  const out = Object.assign(new EventEmitter(), {
    columns: 100,
    rows: 60,
    isTTY: false,
    frames: [] as string[],
    write(chunk: string) {
      this.frames.push(chunk);
      return true;
    },
  });
  // Ink pulls input: it listens for 'readable' and drains with read() until
  // null. Model that with a small queue the press helper pushes into.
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
  const app = render(el, { stdout: out as never, stdin: input as never, debug: true, patchConsole: false });
  // Ink 5 listens to raw stdin data and parses keypresses itself.
  const press = (str: string) => {
    queue.push(str);
    input.emit("readable");
  };
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escapes requires matching the escape character
  const frame = () => (out.frames.at(-1) ?? "").replace(/\u001b\[[0-9;]*m/g, "");
  return { app, press, frame };
}

function seedHistory(): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-hist-"));
  const path = join(dir, "history.jsonl");
  writeFileSync(
    path,
    [1, 2].map((i) => JSON.stringify({ text: `prompt number ${i}`, cwd: "/w", at: i })).join("\n") + "\n",
    "utf-8",
  );
  return path;
}

function box(historyPath: string, onChange: (v: string) => void) {
  return React.createElement(InputBox as never, {
    value: "",
    onChange,
    onSubmit: () => {},
    onCancel: () => {},
    cwd: "/w",
    historyPath,
  });
}

async function tick(ms = 30): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

describe("InputBox history browse", () => {
  it.skipIf(!!process.env.CI)("esc opens the browser, enter refills the picked entry", async () => {
    const hist = seedHistory();
    const values: string[] = [];
    const h = harness(box(hist, (v) => values.push(v)));
    await tick();
    h.press("\u001B");
    await tick();
    expect(h.frame()).toContain("reverse-search");
    // Newest first: "prompt number 2" is the initial highlight; accept it.
    h.press("\r");
    await tick();
    expect(values.at(-1)).toBe("prompt number 2");
    h.app.unmount();
  });

  it.skipIf(!!process.env.CI)("esc-cancel restores the draft typed before browsing", async () => {
    const hist = seedHistory();
    const values: string[] = [];
    let current = "";
    const onChange = (v: string) => {
      current = v;
      values.push(v);
    };
    // Start with a draft already in the composer.
    const Draft = () => {
      const [v, setV] = React.useState("my draft");
      return React.createElement(InputBox as never, {
        value: v,
        onChange: (nv: string) => {
          setV(nv);
          onChange(nv);
        },
        onSubmit: () => {},
        onCancel: () => {},
        cwd: "/w",
        historyPath: hist,
      });
    };
    const h = harness(React.createElement(Draft));
    await tick();
    h.press("\u001B");
    await tick();
    expect(h.frame()).toContain("reverse-search");
    h.press("\u001B");
    await tick();
    expect(values.at(-1)).toBe("my draft");
    h.app.unmount();
  });

  it.skipIf(!!process.env.CI)("one undo after a refill restores the pre-refill draft", async () => {
    const hist = seedHistory();
    let current = "";
    const Draft = () => {
      const [v, setV] = React.useState("my draft");
      current = v;
      return React.createElement(InputBox as never, {
        value: v,
        onChange: (nv: string) => setV(nv),
        onSubmit: () => {},
        onCancel: () => {},
        cwd: "/w",
        historyPath: hist,
      });
    };
    const h = harness(React.createElement(Draft));
    await tick();
    h.press("\u001B");
    await tick();
    expect(h.frame()).toContain("reverse-search");
    h.press("\r");
    await tick();
    expect(current).toBe("prompt number 2");
    // ctrl+- reaches the terminal as the bare 0x1f byte.
    h.press("\u001F");
    await tick();
    expect(current).toBe("my draft");
    h.app.unmount();
  });
});

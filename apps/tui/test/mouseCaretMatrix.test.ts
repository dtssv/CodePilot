// biome-ignore-all lint/suspicious/noControlCharactersInRegex: matching ANSI/control bytes is intentional
// Branch-matrix tests for terminal input parsing (mouse) and caret parking —
// the pure logic layer of the TUI input surface.

import { describe, it, expect } from "vitest";
import { Writable } from "node:stream";
import { parseMouseSequences } from "../src/ui/mouse.js";
import { createCaretStdout, setCaretRegion } from "../src/ui/caret.js";

describe("parseMouseSequences branch matrix", () => {
  it("SGR press reports button, position (0-based), and modifier bits", () => {
    const { events, text } = parseMouseSequences("[<0;10;5M");
    expect(text).toBe("");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      x: 9,
      y: 4,
      button: "left",
      action: "press",
      shift: false,
      ctrl: false,
    });
  });

  it("SGR release (m) maps to release action; middle/right buttons dispatch", () => {
    const rel = parseMouseSequences("[<0;3;3m").events[0];
    expect(rel.action).toBe("release");
    expect(parseMouseSequences("[<1;3;3M").events[0].button).toBe("middle");
    expect(parseMouseSequences("[<2;3;3M").events[0].button).toBe("right");
  });

  it("modifier bits decode shift/alt/ctrl; motion bit maps to move; wheel bit maps wheel buttons", () => {
    const modded = parseMouseSequences("[<28;5;5M").events[0];
    expect(modded).toMatchObject({ shift: true, alt: true, ctrl: true });
    const moved = parseMouseSequences("[<32;5;5M").events[0];
    expect(moved.action).toBe("move");
    const wheelUp = parseMouseSequences("[<64;5;5M").events[0];
    expect(wheelUp.button).toBe("wheelUp");
    const wheelDown = parseMouseSequences("[<65;5;5M").events[0];
    expect(wheelDown.button).toBe("wheelDown");
  });

  it("X10 reports parse with byte offsets; none-button non-motion yields no event", () => {
    const bytes = `[M${String.fromCharCode(32, 32 + 4, 32 + 2)}`;
    const { events } = parseMouseSequences(bytes);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      x: 3,
      y: 1,
      button: "left",
      action: "press",
    });
    const none = parseMouseSequences(`[M${String.fromCharCode(32 + 3, 33, 33)}`).events;
    expect(none).toEqual([]);
  });

  it("surrounding text survives report extraction; multiple reports in one chunk all parse", () => {
    const { events, text } = parseMouseSequences("ab[<0;2;2Mcd[<1;3;3Me");
    expect(text).toBe("abcde");
    expect(events).toHaveLength(2);
  });
});

describe("caret parking stdout matrix", () => {
  function fakeReal() {
    const writes: string[] = [];
    const real = new Writable({
      write(chunk, _enc, done) {
        writes.push(chunk.toString());
        done();
      },
    }) as unknown as NodeJS.WriteStream;
    Object.assign(real, { columns: 80, rows: 24, isTTY: true });
    return { real, writes };
  }

  it("parks the cursor after newline frames at the declared region cell", () => {
    const { real, writes } = fakeReal();
    const caret = createCaretStdout(real);
    const node = {
      yogaNode: {
        getComputedTop: () => 2,
        getComputedLeft: () => 3,
        getComputedWidth: () => 40,
        getComputedHeight: () => 5,
      },
    };
    setCaretRegion(node as never, () => ({ line: 1, col: 4 }));
    caret.stdout.write("frame line\n");
    const tail = writes.join("");
    expect(tail).toContain("frame line\n");
    expect(tail).toContain("7");
    expect(tail).toMatch(/\[\d+;\d+H/);
    caret.stdout.write("next\n");
    expect(writes.join("")).toContain("8");
    caret.dispose();
  });

  it("writes without a newline do not trigger a park", () => {
    const { real, writes } = fakeReal();
    const caret = createCaretStdout(real);
    setCaretRegion(null);
    caret.stdout.write("partial");
    expect(writes.join("")).toBe("partial");
    caret.dispose();
  });

  it("unmapped region leaves the cursor untouched", () => {
    const { real, writes } = fakeReal();
    const caret = createCaretStdout(real);
    setCaretRegion(null);
    caret.stdout.write("frame\n");
    expect(writes.join("")).toBe("frame\n");
    caret.dispose();
  });
});

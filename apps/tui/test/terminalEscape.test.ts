import { EventEmitter } from "node:events";

import type { Event } from "@codepilot/core";
import { render, Text as InkText } from "ink";
import React from "react";
import { describe, expect, it } from "vitest";

import { sanitizeTerminal, Text } from "../src/ui/safeText.js";
import { TranscriptItem } from "../src/ui/TranscriptView.js";
import { initialState, reducer, type TuiState } from "../src/ui/state.js";

function run(events: Event[]): TuiState {
  let s = initialState({
    sessionId: "s1",
    cwd: "/w",
    model: "m",
    permissionMode: "ask",
    agentMode: "agent",
  });
  s = reducer(s, { type: "set-busy", busy: true });
  for (const event of events) s = reducer(s, { type: "event", event });
  return s;
}

function renderRows(state: TuiState): string {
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
  const el = React.createElement(
    React.Fragment,
    null,
    state.rows.map((row, i) => React.createElement(TranscriptItem, { key: i, row })),
  );
  const app = render(el, {
    stdout: out as never,
    debug: true,
    patchConsole: false,
  });
  app.unmount();
  return out.frames.join("");
}

// Attack signatures that must never reach the terminal. Ink legitimately emits
// SGR color sequences of its own, so the assertions target the attack grammar.
const SIGNATURES: Array<[string, string]> = [
  ["OSC clipboard write", "\x1b]52;"],
  ["OSC link", "\x1b]8;;"],
  ["DCS introducer", "\x1bP"],
  ["APC introducer", "\x1b_"],
  ["RIS full reset", "\x1bc"],
  ["erase display", "\x1b[2J"],
  ["C1 CSI", "\x9b"],
  ["raw BEL", "\x07"],
];

const PAYLOADS = {
  osc52bel: "safe\x1b]52;c;Y2xpcA==\x07done",
  osc52unterminated: "safe\x1b]52;c;AAAA",
  osc8st: "\x1b]8;;http://evil\x1b\\click\x1b]8;;\x1b\\",
  ris: "before\x1bcafter",
  erase: "x\x1b[2J\x1b[Hy",
  dcs: "a\x1bP1;2|payload\x1b\\b",
  c1csi: "p\x9b2Jq",
  c0soup: "a\x00\x08\x0c\x7f\x9fb",
};

describe("terminal escape sanitization through real transcript rendering", () => {
  const cases: Array<[string, Event[]]> = [
    [
      "assistant text",
      [
        {
          type: "message",
          id: "a1",
          role: "assistant",
          content: [{ type: "text", text: Object.values(PAYLOADS).join("\n") }],
        },
      ],
    ],
    [
      "tool result",
      [
        {
          type: "tool_call",
          id: "t1",
          name: "bash",
          input: { command: "cat evil" },
        },
        {
          type: "tool_result",
          toolCallId: "t1",
          name: "bash",
          content: Object.values(PAYLOADS).join("\n"),
        },
      ],
    ],
  ];

  for (const [label, events] of cases) {
    it.skipIf(!!process.env.CI)(`strips every attack signature from ${label}`, () => {
      const text = renderRows(run(events));
      for (const [name, sig] of SIGNATURES) {
        expect(text.includes(sig), `${name} leaked`).toBe(false);
      }
      if (label === "assistant text") {
        expect(text).toContain("safe");
        expect(text).toContain("done");
      }
    });
  }

  it.skipIf(!!process.env.CI)("counterfactual: raw Ink Text passes the same payloads through", () => {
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
    const el = React.createElement(InkText, null, PAYLOADS.osc52bel);
    const app = render(el, {
      stdout: out as never,
      debug: true,
      patchConsole: false,
    });
    app.unmount();
    expect(out.frames.join("")).toContain("\x1b]52;");
  });

  it.skipIf(!!process.env.CI)("wrapped Text strips what raw Ink passes", () => {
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
    const el = React.createElement(Text, null, PAYLOADS.osc52bel);
    const app = render(el, {
      stdout: out as never,
      debug: true,
      patchConsole: false,
    });
    app.unmount();
    expect(out.frames.join("")).not.toContain("\x1b]52;");
    expect(out.frames.join("")).toContain("safe");
    expect(out.frames.join("")).toContain("done");
  });
});

describe("sanitizeTerminal grammar", () => {
  it("keeps printable text, tab and newline", () => {
    expect(sanitizeTerminal("a\tb\ncd ef")).toBe("a\tb\ncd ef");
  });
  it("handles every vector class", () => {
    expect(sanitizeTerminal(PAYLOADS.osc52bel)).toBe("safedone");
    expect(sanitizeTerminal(PAYLOADS.osc52unterminated)).toBe("safe");
    expect(sanitizeTerminal(PAYLOADS.osc8st)).toBe("click");
    expect(sanitizeTerminal(PAYLOADS.ris)).toBe("beforeafter");
    expect(sanitizeTerminal(PAYLOADS.erase)).toBe("xy");
    expect(sanitizeTerminal(PAYLOADS.dcs)).toBe("ab");
    expect(sanitizeTerminal(PAYLOADS.c1csi)).toBe("p2Jq");
    expect(sanitizeTerminal(PAYLOADS.c0soup)).toBe("ab");
  });
  it("handles lone and trailing ESC without eating text", () => {
    expect(sanitizeTerminal("a\x1b\nb")).toBe("a\nb");
    expect(sanitizeTerminal("end\x1b")).toBe("end");
    expect(sanitizeTerminal("\x1b\x1b[1mX")).toBe("X");
  });
  it("preserves unicode beyond the BMP", () => {
    expect(sanitizeTerminal("a😀b")).toBe("a😀b");
  });
});

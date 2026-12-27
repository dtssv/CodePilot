// Trajectory panel markup: one session's steps, clipped inside the panel.

import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { TrajectoryPanel } from "../src/components/TrajectoryPanel.js";
import type { Row } from "../src/state/rows.js";

const usage = { input: 10, output: 4 };

function render(sessionId: string, rows: Row[]): string {
  return renderToStaticMarkup(
    createElement(TrajectoryPanel, {
      rows,
      sessionId,
      usage,
      onClose() {},
    }),
  );
}

describe("TrajectoryPanel", () => {
  it("renders only the rows it is given, numbered from the first step", () => {
    const html = render("sess-current", [
      {
        kind: "message",
        at: 1,
        msg: {
          id: "u1",
          role: "user",
          text: "current session prompt",
          streaming: false,
        },
      },
      {
        kind: "tool",
        at: 2,
        tool: {
          id: "t1",
          name: "bash",
          status: "ok",
          input: { command: "git status --short" },
        },
      },
    ]);
    expect(html).toContain("current session prompt");
    expect(html).toContain("git status --short");
    expect(html).toContain(">1<");
    expect(html).toContain(">2<");
    expect(html).not.toContain(">150<");
    expect(html).not.toContain("other session command");
  });

  it("keeps a long unbroken command inside the clipped column", () => {
    const command = `PY="${"C:/Users/signl/AppData/Local/Programs/Python/python.exe"}" && echo ${"x".repeat(240)}`;
    const html = render("sess-long", [
      {
        kind: "tool",
        at: 1,
        tool: { id: "t-long", name: "bash", status: "ok", input: { command } },
      },
    ]);
    expect(html).toContain("break-all");
    expect(html).toContain("overflow-hidden");
    expect(html).toContain("Expand");
    expect(html).toContain("python.exe");
  });

  it("renders two tool rows even when they share a call id", () => {
    const html = render("sess-dup", [
      {
        kind: "tool",
        at: 1,
        tool: {
          id: "same",
          name: "bash",
          status: "ok",
          input: { command: "echo one" },
        },
      },
      {
        kind: "tool",
        at: 2,
        tool: {
          id: "same",
          name: "bash",
          status: "ok",
          input: { command: "echo two" },
        },
      },
    ]);
    expect(html).toContain("echo one");
    expect(html).toContain("echo two");
    expect(html).toContain(">1<");
    expect(html).toContain(">2<");
  });
});

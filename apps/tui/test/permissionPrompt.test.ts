import { EventEmitter } from "node:events";
import { render } from "ink";
import React from "react";
import { describe, expect, it } from "vitest";
import { PermissionPrompt } from "../src/ui/PermissionPrompt.js";

function renderText(el: React.ReactElement): string {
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
  const app = render(el, { stdout: out as never, debug: true, patchConsole: false });
  app.unmount();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI
  return (out.frames.at(-1) ?? "").replace(/\u001b\[[0-9;]*m/g, "");
}

describe("PermissionPrompt layout", () => {
  it.skipIf(!!process.env.CI)("renders three primary buttons and the secondary hint line", () => {
    const text = renderText(
      React.createElement(PermissionPrompt, {
        toolName: "bash",
        input: { command: "rm -rf /tmp/x" },
        reason: "clean up",
        onDecide: () => {},
      }),
    );
    expect(text).toContain("Allow once");
    expect(text).toContain("Always allow");
    expect(text).toContain("Deny");
    // secondary actions compressed into the hint line, not full rows
    expect(text).toContain("more:");
    expect(text).toContain("always (project)");
    // six vertical option rows are gone: labels must not appear padded in a column
    expect(text).not.toContain("Deny w/ feedback  ");
  });
  it.skipIf(!!process.env.CI)("shows the explain hint only when onExplain is provided", () => {
    const withExplain = renderText(
      React.createElement(PermissionPrompt, {
        toolName: "bash",
        input: { command: "ls" },
        reason: "",
        onDecide: () => {},
        onExplain: () => Promise.resolve("x"),
      }),
    );
    expect(withExplain).toContain("e explain");
    const without = renderText(
      React.createElement(PermissionPrompt, {
        toolName: "bash",
        input: { command: "ls" },
        reason: "",
        onDecide: () => {},
      }),
    );
    expect(without).not.toContain("e explain");
  });
});

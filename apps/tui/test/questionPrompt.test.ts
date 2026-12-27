// biome-ignore-all lint/suspicious/noControlCharactersInRegex: matching ANSI/control bytes is intentional
import { EventEmitter } from "node:events";
import { render } from "ink";
import React from "react";
import { describe, expect, it } from "vitest";
import { QuestionPrompt } from "../src/ui/QuestionPrompt.js";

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
  const app = render(el, {
    stdout: out as never,
    debug: true,
    patchConsole: false,
  });
  app.unmount();
  return (out.frames.at(-1) ?? "").replace(/\u001b\[[0-9;]*m/g, "");
}

describe("QuestionPrompt risk emphasis", () => {
  it.skipIf(!!process.env.CI)("renders a warning detail separately from the question", () => {
    const text = renderText(
      React.createElement(QuestionPrompt, {
        request: {
          requestId: "r",
          questions: [
            {
              id: "trust",
              question: "Trust this project?",
              warning: "Project slash commands pre-approve tools:\n  /deploy: bash",
              options: [{ label: "Trust" }, { label: "Do not trust" }],
            },
          ],
        },
        onDone: () => {},
      }),
    );
    expect(text).toContain("Trust this project?");
    expect(text).toContain("Project slash commands pre-approve tools:");
    expect(text).toContain("/deploy: bash");
  });
});

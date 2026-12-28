import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ThinkingText } from "../src/components/ThinkingText.js";

function classTokens(html: string): string[] {
  const match = /class="([^"]*)"/.exec(html);
  return match ? match[1]!.split(/\s+/).filter(Boolean) : [];
}

describe("ThinkingText", () => {
  it("keeps live reasoning in a fixed-height internal scroll box", () => {
    const html = renderToStaticMarkup(createElement(ThinkingText, { text: "step one\nstep two", active: true }));
    const tokens = classTokens(html);
    expect(tokens).toContain("overflow-y-auto");
    expect(tokens).toContain("overscroll-contain");
    expect(tokens).toContain("h-48");
    expect(tokens).toContain("max-h-48");
    expect(html).toContain("data-thinking-scroll");
    expect(html).toContain("step one");
  });

  it("bounds expanded completed reasoning without reserving empty height", () => {
    const html = renderToStaticMarkup(createElement(ThinkingText, { text: "done", active: false }));
    const tokens = classTokens(html);
    expect(tokens).toContain("max-h-48");
    expect(tokens).not.toContain("h-48");
    expect(html).not.toContain("…");
  });
});

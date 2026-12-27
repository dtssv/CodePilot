import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DiffBlock } from "../src/components/DiffBlock.js";
import { fileChangeFromManifest, fileChangeFromToolCall } from "../src/state/diff.js";

describe("DiffBlock rendering", () => {
  it("renders inline highlights from the shared diff model", () => {
    const change = fileChangeFromToolCall("edit_file", {
      path: "src/a.ts",
      search: "const name = old;",
      replace: "const name = new;",
    })!;
    const html = renderToStaticMarkup(React.createElement(DiffBlock, { change }));
    expect(html).toContain("src/a.ts");
    expect(html).toContain("const name =");
    // Paired lines carry a highlighted delta span.
    expect(html).toContain("bg-[var(--color-add)]/25");
    expect(html).toContain("bg-[var(--color-remove)]/25");
    expect(html).toContain("Side by side");
  });

  it("shows file navigation for multi-file changes", () => {
    const change = fileChangeFromManifest([
      { tool: "write_file", input: { path: "docs/a.md", content: "aaa" } },
      { tool: "read_file", input: { path: "x" } },
      { tool: "edit_file", input: { path: "src/b.ts", search: "x", replace: "y" } },
    ])!;
    const html = renderToStaticMarkup(React.createElement(DiffBlock, { change }));
    expect(html).toContain("(1/2)");
    expect(html).toContain("docs/a.md");
    expect(html).toContain("Next file");
    // Only the selected file's hunk is shown initially.
    expect(html).not.toContain("src/b.ts —");
  });
});

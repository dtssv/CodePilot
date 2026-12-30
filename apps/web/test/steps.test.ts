import { describe, expect, it } from "vitest";
import React from "react";
import { renderToString } from "react-dom/server";
import { StepGroup } from "../src/components/transcript/Steps.js";
import { TranscriptSearchContext } from "../src/components/transcript/contexts.js";
import type { ToolRow } from "../src/state/rows.js";

function tool(over: Partial<ToolRow> = {}): ToolRow {
  return {
    id: "t1",
    name: "bash",
    input: { command: "echo hi" },
    status: "ok",
    result: "hi",
    ...over,
  } as ToolRow;
}

// Above the auto-open threshold (3+) so the group has a fold header.
function group(): ToolRow[] {
  return [
    tool({ id: "t1" }),
    tool({ id: "t2", name: "write_file", input: { path: "a.txt", content: "x" } }),
    tool({ id: "t3", name: "read_file", input: { path: "b.txt" }, result: "y" }),
  ];
}

function renderGroup(search: { query: string; caseSensitive: boolean } | undefined): string {
  return renderToString(
    React.createElement(
      TranscriptSearchContext.Provider,
      { value: search },
      React.createElement(StepGroup, {
        items: group().map((tool) => ({ type: "tool" as const, tool })),
        live: false,
      }),
    ),
  );
}

describe("expanded step-group header", () => {
  it("pins the expanded group header to the scroll viewport", () => {
    const html = renderGroup({ query: "echo hi", caseSensitive: false });
    expect(html).toContain("sticky top-0");
    expect(html).toContain("bg-[var(--color-bg)]");
  });

  it("does not pin the folded summary row", () => {
    const html = renderGroup(undefined);
    expect(html).not.toContain("sticky top-0");
  });
});

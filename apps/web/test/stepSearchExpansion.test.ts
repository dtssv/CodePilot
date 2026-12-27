// Search-driven expansion wiring: a folded step group/step whose tool corpus
// matches the transcript-search context renders OPEN (its detail reaches the
// DOM, where the find pass can highlight it); without a query the same group
// stays folded. SSR text assertions — the fold state is fully encoded in
// whether the detail markup exists.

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
    input: { command: "grep needle src" },
    status: "ok",
    result: "src/a.ts:const needle = 1",
    ...over,
  } as ToolRow;
}

// Three finished steps — above the auto-open threshold, so the group folds.
function group(): ToolRow[] {
  return [
    tool({ id: "t1" }),
    tool({ id: "t2", name: "read_file", input: { path: "x" }, result: "y" }),
    tool({ id: "t3", name: "read_file", input: { path: "z" }, result: "w" }),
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

describe("search-driven step expansion", () => {
  it("a folded group stays folded without a search query", () => {
    const html = renderGroup(undefined);
    expect(html).not.toContain("src/a.ts:const needle = 1");
  });

  it("a matching query forces the group open — the hit text enters the DOM", () => {
    const html = renderGroup({ query: "needle", caseSensitive: false });
    expect(html).toContain("grep needle src");
  });

  it("a hit inside the result body opens the item detail too, not just the group", () => {
    // "const needle" appears only in the result body — visible solely when the
    // per-item fold opens. The group opening alone cannot surface it.
    const html = renderGroup({ query: "const needle", caseSensitive: false });
    expect(html).toContain("src/a.ts:const needle = 1");
  });

  it("a non-matching query leaves the fold untouched", () => {
    const html = renderGroup({ query: "zzz-absent", caseSensitive: false });
    expect(html).not.toContain("grep needle src");
  });
});

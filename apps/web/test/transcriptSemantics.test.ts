// Transcript accessibility and selection semantics: the mounted window keeps
// its DOM bounded, exposes a labelled live log region, marks spacer nodes
// inert for assistive tech, and only accepts selections fully contained in
// the transcript root.

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Transcript } from "../src/components/transcript/Transcript.js";
import { selectedTextInRoot, type SelectionLike } from "../src/components/transcript/selection.js";
import type { Row } from "../src/state/rows.js";

function rows(count: number): Row[] {
  return Array.from({ length: count }, (_, i) => ({
    kind: "message" as const,
    at: i,
    msg: {
      id: `m${i}`,
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: `message ${i}`,
      streaming: false,
    },
  }));
}

function renderTranscript(rowCount: number): string {
  // useLayoutEffect is intentionally inert under renderToStaticMarkup; silence
  // the server-render warning while still exercising the real component tree.
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    return renderToStaticMarkup(
      React.createElement(Transcript, {
        rows: rows(rowCount),
        status: "idle",
        onDecide: () => undefined,
        onAnswer: () => undefined,
        onRetry: () => undefined,
      }),
    );
  } finally {
    error.mockRestore();
  }
}

function selection(overrides: Partial<SelectionLike> & { commonAncestor?: Node }): SelectionLike {
  const node = overrides.commonAncestor ?? ({} as Node);
  return {
    isCollapsed: overrides.isCollapsed ?? false,
    rangeCount: overrides.rangeCount ?? 1,
    getRangeAt: overrides.getRangeAt ?? (() => ({ commonAncestorContainer: node })),
    toString: overrides.toString ?? (() => "selected text"),
  };
}

describe("transcript window accessibility", () => {
  it("exposes a labelled live log region for screen readers", () => {
    const html = renderTranscript(4);
    expect(html).toContain('role="log"');
    expect(html).toContain('aria-label="Conversation"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-relevant="additions text"');
  });

  it("renders only a bounded DOM window for a 10k-message session", () => {
    const started = performance.now();
    const html = renderTranscript(10_000);
    expect(performance.now() - started).toBeLessThan(1500);
    const mounted = html.match(/data-block-key=/g) ?? [];
    expect(mounted.length).toBeGreaterThan(0);
    expect(mounted.length).toBeLessThanOrEqual(96);
    // The unmounted prefix is represented by an inert spacer, never real rows.
    expect(html).toMatch(/aria-hidden="true"[^>]*style="height:[1-9]/);
  });

  it("keeps small sessions fully mounted without inert spacers", () => {
    const html = renderTranscript(4);
    expect((html.match(/data-block-key=/g) ?? []).length).toBe(4);
    expect(html).not.toMatch(/aria-hidden="true" style="height:/);
  });
});

describe("transcript selection semantics", () => {
  const inside = {} as Node;
  const outside = {} as Node;
  const root = { contains: (node: Node) => node === inside };

  it("returns trimmed text only when the selection is fully inside the transcript root", () => {
    expect(selectedTextInRoot(root, selection({ commonAncestor: inside, toString: () => "  hello world  " }))).toBe("hello world");
    expect(selectedTextInRoot(root, selection({ commonAncestor: outside }))).toBe("");
  });

  it("rejects collapsed, empty-range, and missing selections", () => {
    expect(selectedTextInRoot(root, selection({ commonAncestor: inside, isCollapsed: true }))).toBe("");
    expect(selectedTextInRoot(root, selection({ commonAncestor: inside, rangeCount: 0 }))).toBe("");
    expect(selectedTextInRoot(root, null)).toBe("");
    expect(selectedTextInRoot(null, selection({ commonAncestor: inside }))).toBe("");
  });

  it("drops whitespace-only transcript selections", () => {
    expect(selectedTextInRoot(root, selection({ commonAncestor: inside, toString: () => "   \n\t " }))).toBe("");
  });
});

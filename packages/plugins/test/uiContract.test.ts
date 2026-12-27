import { describe, expect, it } from "vitest";

import { PLUGIN_UI_MAX_NODES, PLUGIN_UI_SCHEMA_VERSION, validatePluginUiEvent, validatePluginUiFrame, type PluginUiNode } from "../src/uiContract.js";

function frame(root: PluginUiNode, extra: Record<string, unknown> = {}): unknown {
  return { v: PLUGIN_UI_SCHEMA_VERSION, panelId: "p1", ...extra, root };
}

describe("plugin UI frame validation", () => {
  it("accepts a representative tree covering every primitive", () => {
    const result = validatePluginUiFrame(
      frame({
        type: "card",
        title: "Build report",
        children: [
          { type: "text", text: "status", tone: "success", bold: true },
          { type: "markdown", text: "**bold** and `code`" },
          { type: "code", text: "const x = 1;", language: "ts" },
          {
            type: "box",
            direction: "row",
            gap: "md",
            children: [
              { type: "progress", label: "half", value: 0.5 },
              { type: "progress", label: "indeterminate" },
            ],
          },
          {
            type: "table",
            columns: [
              { key: "n", label: "Name" },
              { key: "v", label: "Value" },
            ],
            rows: [["a", 1, true, null]],
          },
          {
            type: "keyValue",
            entries: [{ label: "commit", value: "abc123", tone: "dim" }],
          },
          { type: "button", key: "retry", label: "Retry", tone: "primary" },
          {
            type: "form",
            key: "confirm",
            submitLabel: "Deploy",
            children: [
              {
                type: "input",
                key: "env",
                label: "Environment",
                placeholder: "prod",
              },
              {
                type: "select",
                key: "region",
                options: [{ value: "us", label: "US" }],
                value: "us",
              },
            ],
          },
        ],
      }),
    );
    expect(result).toMatchObject({ ok: true });
  });

  it("rejects structurally malformed trees with a readable reason", () => {
    for (const bad of [
      { v: PLUGIN_UI_SCHEMA_VERSION, panelId: "p1", root: { type: "unknown" } },
      { v: 999, panelId: "p1", root: { type: "text", text: "x" } },
      { v: PLUGIN_UI_SCHEMA_VERSION, root: { type: "text", text: "x" } },
      frame({ type: "text", text: "ok", hack: true }),
      frame({ type: "table", columns: [], rows: [] }),
      frame({ type: "select", key: "s", options: [] }),
    ]) {
      const result = validatePluginUiFrame(bad);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason.length).toBeGreaterThan(10);
    }
  });

  it("rejects input/select outside a form with the parentage rule", () => {
    for (const root of [
      { type: "input", key: "i" },
      {
        type: "box",
        children: [{ type: "select", key: "s", options: [{ value: "a", label: "a" }] }],
      },
      {
        type: "card",
        children: [{ type: "card", children: [{ type: "input", key: "deep" }] }],
      },
    ]) {
      const result = validatePluginUiFrame(frame(root as PluginUiNode));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain("outside a form");
    }
    // Inside a form at any depth is legal.
    expect(
      validatePluginUiFrame(
        frame({
          type: "form",
          key: "f",
          children: [{ type: "box", children: [{ type: "input", key: "i" }] }],
        }),
      ).ok,
    ).toBe(true);
  });

  it("rejects duplicate element keys", () => {
    const result = validatePluginUiFrame(
      frame({
        type: "box",
        children: [
          { type: "button", key: "same", label: "a" },
          { type: "form", key: "same", children: [] },
        ],
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("duplicate element key");
  });

  it("enforces node-count and depth caps", () => {
    const wide: PluginUiNode = { type: "box", children: [] };
    for (let i = 0; i < PLUGIN_UI_MAX_NODES; i++) {
      (wide as { children: PluginUiNode[] }).children.push({
        type: "text",
        text: "x",
      });
    }
    expect(validatePluginUiFrame(frame(wide)).ok).toBe(false);

    let deep: PluginUiNode = { type: "text", text: "bottom" };
    for (let i = 0; i < 30; i++) deep = { type: "card", children: [deep] };
    const result = validatePluginUiFrame(frame(deep));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("deep");
  });

  it("enforces per-field text length caps", () => {
    const result = validatePluginUiFrame(frame({ type: "text", text: "x".repeat(9000) }));
    expect(result.ok).toBe(false);
  });

  it("rejects keys with characters hostile to routing and lookup", () => {
    for (const badKey of ["has space", "dot.key", "unicode-键", ""]) {
      const result = validatePluginUiFrame(frame({ type: "button", key: badKey, label: "x" }));
      expect(result.ok).toBe(false);
    }
  });
});

describe("plugin UI event validation", () => {
  it("accepts press and submit events", () => {
    expect(validatePluginUiEvent({ type: "press", key: "retry" }).ok).toBe(true);
    expect(
      validatePluginUiEvent({
        type: "submit",
        key: "confirm",
        values: { env: "prod" },
      }).ok,
    ).toBe(true);
  });

  it("rejects malformed events", () => {
    for (const bad of [{ type: "press" }, { type: "submit", key: "f" }, { type: "click", key: "x" }, { type: "press", key: "x", extra: true }]) {
      expect(validatePluginUiEvent(bad).ok).toBe(false);
    }
  });
});

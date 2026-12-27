// Plugin-UI renderer safety and state-fold tests. The renderer's security
// claim is structural — trees produce React elements with text as children,
// never markup — and server-side rendering makes that claim observable:
// injection payloads must arrive in the output as escaped text, never as
// interpretable HTML. Runs in node: renderToStaticMarkup needs no DOM.

import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { PluginUiPanel } from "../src/components/PluginUiPanel.js";
import type { PluginUiFrame, PluginUiNode } from "@codepilot/contracts/pluginUi.js";
import { applyEvent } from "../src/state/reduceEvents.js";
import { initialState, reducer } from "../src/state/reduceCore.js";
import type { Event } from "@codepilot/core";

function frameWith(root: PluginUiNode): PluginUiFrame {
  return { v: 1, panelId: "p1", title: "T", root };
}

function render(node: PluginUiNode): string {
  return renderToStaticMarkup(
    createElement(PluginUiPanel, {
      plugin: "plug",
      frame: frameWith(node),
      onEvent: () => {},
    }),
  );
}

const XSS_VECTORS: Array<[string, string]> = [
  ["script tag", `<script>alert(1)</script>`],
  ["img onerror", `<img src=x onerror="alert(1)">`],
  ["svg onload", `<svg onload="alert(1)">`],
  ["javascript href", `<a href="javascript:alert(1)">x</a>`],
  ["iframe", `<iframe src="https://evil.example"></iframe>`],
  ["event-handler div", `<div onclick="alert(1)">x</div>`],
];

/** Assert the payload never materialized as markup. Escaped payload TEXT is
 * the correct outcome — `&lt;img onerror=…&gt;` inside a text node renders as
 * literal characters and can never execute — so the assertions target the
 * unescaped shapes only: tag openings, raw attribute syntax, live URLs. */
function expectInert(html: string, payload: string): void {
  expect(html).not.toContain(payload);
  expect(html).not.toContain("<script");
  expect(html).not.toContain("<img");
  expect(html).not.toContain("<svg");
  expect(html).not.toContain("<iframe");
  // No live javascript: URL — escaped text may mention the scheme as
  // characters; the hazard is only the scheme inside a real href attribute.
  expect(html).not.toMatch(/href="javascript:/i);
  // No REAL event-handler attribute: escaped text contains `onerror=` only
  // inside `&quot;`-delimited character data, never as `="…"` attribute syntax.
  expect(html).not.toMatch(/on(error|load|click)="[^&]/);
}

describe("plugin UI renderer XSS inertness", () => {
  for (const [label, payload] of XSS_VECTORS) {
    it(`text primitive renders ${label} as inert escaped text`, () => {
      const html = render({ type: "text", text: payload });
      expectInert(html, payload);
      // The text itself survives, escaped — inert rendering, not silent
      // dropping: the user sees exactly what the plugin sent.
      expect(html).toContain("&lt;");
    });
  }

  it("attribute breakout in input placeholders is escaped as character data", () => {
    // Attributes are the one place plugin text lands inside markup syntax;
    // React's attribute escaping is the barrier, and it must hold.
    const payload = `" autofocus onfocus="alert(1)`;
    const html = renderToStaticMarkup(
      createElement(PluginUiPanel, {
        plugin: "plug",
        frame: frameWith({
          type: "form",
          key: "f",
          children: [{ type: "input", key: "i", placeholder: payload }],
        }),
        onEvent: () => {},
      }),
    );
    expect(html).not.toContain(payload);
    expect(html).not.toContain(`placeholder="${payload}`);
    expect(html).not.toMatch(/onfocus="[^&]/);
    expect(html).toContain("&quot;");
  });

  it("markdown routes through the safe pipeline: raw HTML never interpreted", () => {
    const payload = `<script>alert(1)</script>`;
    const html = render({
      type: "markdown",
      text: `# hi\n\n${payload}\n\n<img src=x onerror="alert(1)">`,
    });
    expectInert(html, payload);
  });

  it("table cells are text, never markup", () => {
    const payload = `<script>alert(1)</script>`;
    const html = render({
      type: "table",
      columns: [{ key: "a", label: "A" }],
      rows: [[payload]],
    });
    expectInert(html, payload);
  });

  it("button labels are text, never markup", () => {
    const payload = `<img src=x onerror="alert(1)">`;
    const html = render({ type: "button", key: "go", label: payload });
    expectInert(html, payload);
  });

  it("card titles are text, never markup", () => {
    const payload = `<svg onload="alert(1)">`;
    const html = render({
      type: "card",
      title: payload,
      children: [{ type: "text", text: "x" }],
    });
    expectInert(html, payload);
  });

  it("the tree carries no markup surface at all: every vector across every primitive escapes", () => {
    // One tree exercising every container primitive with payloads nested
    // deep — the recursion itself must never special-case a passthrough.
    const payload = `<script>alert(1)</script>`;
    const tree: PluginUiNode = {
      type: "box",
      children: [
        {
          type: "card",
          title: payload,
          children: [{ type: "text", text: payload }],
        },
        { type: "keyValue", entries: [{ label: payload, value: payload }] },
        { type: "markdown", text: payload },
      ],
    };
    const html = render(tree);
    expectInert(html, payload);
  });
});

describe("plugin UI state fold", () => {
  const opened = initialState("C:/x");

  it("render upserts, update replaces, unrender removes", () => {
    const render: Event = {
      type: "plugin_ui",
      plugin: "plug",
      panelId: "p1",
      op: "render",
      frame: frameWith({ type: "text", text: "v1" }) as never,
    };
    let state = applyEvent(opened, render);
    expect(state.pluginUi?.["plug/p1"]?.frame.root).toMatchObject({
      type: "text",
      text: "v1",
    });

    const update: Event = {
      type: "plugin_ui",
      plugin: "plug",
      panelId: "p1",
      op: "update",
      frame: frameWith({ type: "text", text: "v2" }) as never,
    };
    state = applyEvent(state, update);
    expect(state.pluginUi?.["plug/p1"]?.frame.root).toMatchObject({
      type: "text",
      text: "v2",
    });

    const unrender: Event = {
      type: "plugin_ui",
      plugin: "plug",
      panelId: "p1",
      op: "unrender",
    };
    state = applyEvent(state, unrender);
    expect(state.pluginUi).toBeUndefined();
  });

  it("session-opened clears panels — frames never replay from history", () => {
    const render: Event = {
      type: "plugin_ui",
      plugin: "plug",
      panelId: "p1",
      op: "render",
      frame: frameWith({ type: "text", text: "v1" }) as never,
    };
    const withPanel = applyEvent(opened, render);
    expect(withPanel.pluginUi).toBeDefined();
    const reopened = reducer(withPanel, {
      type: "session-opened",
      sessionId: "s2",
      agentMode: "agent",
      history: [],
    });
    expect(reopened.pluginUi).toBeUndefined();
  });

  it("the plugin-ui-state action seeds the late-joiner mirror", () => {
    const seeded = reducer(opened, {
      type: "plugin-ui-state",
      frames: [
        {
          plugin: "plug",
          panelId: "p1",
          frame: frameWith({ type: "text", text: "live" }),
        },
      ],
    });
    expect(seeded.pluginUi?.["plug/p1"]?.frame.root).toMatchObject({
      text: "live",
    });
  });
});

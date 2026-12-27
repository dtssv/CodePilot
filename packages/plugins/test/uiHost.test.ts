// Host mediation unit tests: capability gate, schema validation, ownership
// bookkeeping, lifecycle fan-out, and the interaction reverse channel — the
// single path every frame crosses regardless of transport.

import { describe, expect, it } from "vitest";
import { PluginUiHost, PLUGIN_UI_MAX_PANELS_PER_PLUGIN } from "../src/uiHost.js";
import type { PluginUiLifecycleEvent } from "../src/uiHost.js";

function frame(panelId: string, extra: Record<string, unknown> = {}) {
  return {
    v: 1,
    panelId,
    title: "T",
    root: { type: "text", text: "hello" },
    ...extra,
  };
}

function harness(allowed: string[] = ["plug"]) {
  const emitted: PluginUiLifecycleEvent[] = [];
  const audit: Array<{
    kind: string;
    subject: string;
    outcome: string;
    detail: string;
  }> = [];
  const host = new PluginUiHost({
    allowsUi: (plugin) => allowed.includes(plugin),
    emit: (e) => emitted.push(e),
    audit: (row) => audit.push(row),
  });
  return { host, emitted, audit };
}

const noopSink = (): void => {};

describe("PluginUiHost capability gate", () => {
  it("accepts frames from a plugin that declared ui", () => {
    const { host, emitted, audit } = harness();
    const refusal = host.render("plug", frame("p1"), noopSink);
    expect(refusal).toBeNull();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      type: "plugin_ui",
      plugin: "plug",
      panelId: "p1",
      op: "render",
    });
    expect(audit).toHaveLength(0);
  });

  it("refuses frames from an undeclared plugin with a capability_denied audit row", () => {
    const { host, emitted, audit } = harness([]);
    const refusal = host.render("plug", frame("p1"), noopSink);
    expect(refusal).toContain("without declaring");
    expect(emitted).toHaveLength(0);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      kind: "capability_denied",
      outcome: "denied",
      subject: "plug",
    });
  });

  it("fails closed for plugins unknown to the inventory", () => {
    const { host } = harness();
    const refusal = host.render("ghost", frame("p1"), noopSink);
    expect(refusal).not.toBeNull();
  });

  it("enforces the gate on update and unrender-origin paths alike", () => {
    const { host, audit } = harness([]);
    expect(host.update("plug", "p1", { type: "text", text: "x" })).toContain("without declaring");
    // Every push path is gated — not just render.
    expect(audit.length).toBeGreaterThan(0);
  });
});

describe("PluginUiHost schema validation", () => {
  it("rejects invalid frames with a schema_validation audit row", () => {
    const { host, emitted, audit } = harness();
    const refusal = host.render("plug", { v: 1, panelId: "p1", root: { type: "script", text: "x" } }, noopSink);
    expect(refusal).toContain("invalid UI frame");
    expect(emitted).toHaveLength(0);
    expect(audit[0]).toMatchObject({
      kind: "schema_validation",
      outcome: "rejected",
    });
  });

  it("rejects frames with input outside a form", () => {
    const { host } = harness();
    const refusal = host.render("plug", frame("p1", { root: { type: "input", key: "loose", label: "x" } }), noopSink);
    expect(refusal).toContain("outside a form");
  });
});

describe("PluginUiHost panel lifecycle", () => {
  it("update replaces the tree wholesale and keeps the render-time title", () => {
    const { host, emitted } = harness();
    host.render("plug", frame("p1"), noopSink);
    const refusal = host.update("plug", "p1", {
      type: "text",
      text: "replaced",
    });
    expect(refusal).toBeNull();
    const update = emitted.find((e) => e.op === "update");
    expect(update).toBeDefined();
    const f = update!.frame as {
      title?: string;
      root: { type: string; text?: string };
    };
    expect(f.title).toBe("T");
    expect(f.root.text).toBe("replaced");
  });

  it("update on a panel the plugin never rendered is refused", () => {
    const { host } = harness();
    const refusal = host.update("plug", "never", { type: "text", text: "x" });
    expect(refusal).toContain("has not rendered");
  });

  it("a plugin cannot update another plugin's panel", () => {
    const { host } = harness(["plug", "other"]);
    host.render("plug", frame("p1"), noopSink);
    const refusal = host.update("other", "p1", {
      type: "text",
      text: "hijack",
    });
    expect(refusal).toContain("has not rendered");
  });

  it("unrender emits once and is idempotent", () => {
    const { host, emitted } = harness();
    host.render("plug", frame("p1"), noopSink);
    host.unrender("plug", "p1");
    host.unrender("plug", "p1");
    expect(emitted.filter((e) => e.op === "unrender")).toHaveLength(1);
  });

  it("enforces the per-plugin panel cap", () => {
    const { host } = harness();
    for (let i = 0; i < PLUGIN_UI_MAX_PANELS_PER_PLUGIN; i++) {
      expect(host.render("plug", frame(`p${i}`), noopSink)).toBeNull();
    }
    const refusal = host.render("plug", frame("overflow"), noopSink);
    expect(refusal).toContain("cap");
    // Re-rendering an EXISTING panel is not a new panel and stays legal.
    expect(host.render("plug", frame("p0"), noopSink)).toBeNull();
  });

  it("detach drops every panel and emits unrender for each", () => {
    const { host, emitted } = harness();
    host.render("plug", frame("p1"), noopSink);
    host.render("plug", frame("p2"), noopSink);
    host.detach("plug");
    expect(emitted.filter((e) => e.op === "unrender")).toHaveLength(2);
    expect(host.frames()).toHaveLength(0);
  });
});

describe("PluginUiHost interaction reverse channel", () => {
  it("routes a valid event to the owning plugin's sink", () => {
    const { host } = harness();
    const seen: Array<{ panelId: string; event: unknown }> = [];
    host.render("plug", frame("p1"), (panelId, event) => seen.push({ panelId, event }));
    const refusal = host.deliverEvent("plug", "p1", {
      type: "press",
      key: "go",
    });
    expect(refusal).toBeNull();
    expect(seen).toHaveLength(1);
    expect(seen[0].event).toMatchObject({ type: "press", key: "go" });
  });

  it("refuses malformed events at the boundary", () => {
    const { host } = harness();
    host.render("plug", frame("p1"), noopSink);
    const refusal = host.deliverEvent("plug", "p1", {
      type: "press",
      key: "<script>",
    });
    expect(refusal).toContain("invalid UI event");
  });

  it("drops events for vanished panels silently — a click racing unrender is normal", () => {
    const { host } = harness();
    host.render("plug", frame("p1"), noopSink);
    host.unrender("plug", "p1");
    expect(host.deliverEvent("plug", "p1", { type: "press", key: "go" })).toBeNull();
  });

  it("the latest render's sink wins — a re-rendered panel routes to the new channel", () => {
    const { host } = harness();
    const first: unknown[] = [];
    const second: unknown[] = [];
    host.render("plug", frame("p1"), (_p, e) => first.push(e));
    host.render("plug", frame("p1"), (_p, e) => second.push(e));
    host.deliverEvent("plug", "p1", { type: "press", key: "go" });
    expect(first).toHaveLength(0);
    expect(second).toHaveLength(1);
  });
});

describe("PluginUiHost late-joiner mirror", () => {
  it("frames() reflects current state: newest frame per live panel", () => {
    const { host } = harness();
    host.render("plug", frame("p1"), noopSink);
    host.render("plug", frame("p2"), noopSink);
    host.update("plug", "p1", { type: "text", text: "current" });
    host.unrender("plug", "p2");
    const frames = host.frames();
    expect(frames).toHaveLength(1);
    expect(frames[0].panelId).toBe("p1");
    expect((frames[0].frame.root as { text: string }).text).toBe("current");
  });
});

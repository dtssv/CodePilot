import type { PluginCapabilityReport } from "@codepilot/core";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PluginAddView } from "../src/components/PluginsViews.js";
import { installPlugin } from "../src/protocol/clientPlugins.js";

function report(overrides: Partial<PluginCapabilityReport> = {}): PluginCapabilityReport {
  return {
    name: "demo",
    description: "demo plugin",
    version: "1.0.0",
    contentHash: "a".repeat(64),
    resources: { skills: 0, agents: 0, commands: 0 },
    hooks: [],
    mcpServers: [],
    hasRuntime: false,
    runtimeIsolation: "none",
    tools: [],
    toolsPartial: false,
    sideEffects: [],
    sideEffectFree: true,
    summary: "no side effects (skills only)",
    ...overrides,
  };
}

describe("plugin install consent surface", () => {
  it("discloses the in-process runtime isolation posture in the capability report", () => {
    const html = renderToStaticMarkup(
      React.createElement(PluginAddView, {
        sourceInput: "https://example.com/demo.git",
        onSourceChange: () => {},
        confirming: "__url__",
        inspecting: null,
        report: report({ hasRuntime: true, runtimeIsolation: "in-process", sideEffectFree: false }),
        reportError: undefined,
        busy: false,
        onCancel: () => {},
        onInspect: () => {},
        onInstall: () => {},
      }),
    );
    expect(html).toContain("in-process — no worker sandbox");
  });

  it("sends the inspected content hash on install", async () => {
    const pluginsInstall = vi.fn(async () => ({ name: "demo", path: "/tmp/demo" }));
    const host = { wire: { pluginsInstall } } as never;
    await installPlugin(host, "https://example.com/demo.git", "b".repeat(64));
    expect(pluginsInstall).toHaveBeenCalledWith({
      source: "https://example.com/demo.git",
      expectedHash: "b".repeat(64),
    });
  });
});

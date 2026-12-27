import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverPlugins } from "../src/discover.js";

let base: string | undefined;
afterEach(() => {
  if (base) rmSync(base, { recursive: true, force: true });
  base = undefined;
});

function plant(plugin: string, manifest: Record<string, unknown>): void {
  base = base ?? mkdtempSync(join(tmpdir(), "plugdisc-"));
  const dir = join(base, ".codepilot", "plugins", plugin);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest), "utf-8");
}

const valid = { name: "good", description: "d", version: "1.0.0" };

describe("plugin discovery manifest enforcement", () => {
  it("loads valid plugins and reports nothing", async () => {
    plant("good", valid);
    const rejected: Array<{ plugin: string; reason: string }> = [];
    const found = await discoverPlugins(base!, {
      trusted: true,
      onPluginRejected: (r) => rejected.push(r),
    });
    expect([...found.keys()]).toEqual(["good"]);
    expect(rejected).toHaveLength(0);
  });

  it("unknown hook event name → plugin never loads, rejection surfaced with reason", async () => {
    plant("bad-hook", {
      ...valid,
      name: "bad-hook",
      hooks: { NotAnEvent: [{ matcher: "*", command: "x" }] },
    });
    const rejected: Array<{ plugin: string; reason: string }> = [];
    const found = await discoverPlugins(base!, {
      trusted: true,
      onPluginRejected: (r) => rejected.push(r),
    });
    expect(found.has("bad-hook")).toBe(false);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.plugin).toBe("bad-hook");
    expect(rejected[0]!.reason).toContain("invalid manifest");
  });

  it("typo'd permissions key → rejected (the gate must never silently drop)", async () => {
    plant("typo", { ...valid, name: "typo", permisions: ["hooks"] });
    const rejected: Array<{ plugin: string }> = [];
    const found = await discoverPlugins(base!, {
      trusted: true,
      onPluginRejected: (r) => rejected.push(r),
    });
    expect(found.has("typo")).toBe(false);
    expect(rejected).toHaveLength(1);
  });

  it("malformed mcp server → rejected; sibling valid plugin still loads", async () => {
    plant("bad-mcp", {
      ...valid,
      name: "bad-mcp",
      mcpServers: { s: { nope: 1 } },
    });
    plant("good", valid);
    const found = await discoverPlugins(base!, { trusted: true });
    expect(found.has("bad-mcp")).toBe(false);
    expect(found.has("good")).toBe(true);
  });

  it("apiVersion newer than the host implements → rejected with upgrade guidance", async () => {
    plant("future", { ...valid, name: "future", apiVersion: 99 });
    const rejected: Array<{ plugin: string; reason: string }> = [];
    const found = await discoverPlugins(base!, {
      trusted: true,
      onPluginRejected: (r) => rejected.push(r),
    });
    expect(found.has("future")).toBe(false);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toContain("apiVersion 99");
  });

  it("apiVersion at or below the host level loads fine", async () => {
    plant("current", { ...valid, name: "current", apiVersion: 1 });
    const found = await discoverPlugins(base!, { trusted: true });
    expect(found.has("current")).toBe(true);
  });

  it("non-integer apiVersion is a schema rejection", async () => {
    plant("fractional", { ...valid, name: "fractional", apiVersion: 1.5 });
    const rejected: Array<{ plugin: string }> = [];
    const found = await discoverPlugins(base!, {
      trusted: true,
      onPluginRejected: (r) => rejected.push(r),
    });
    expect(found.has("fractional")).toBe(false);
    expect(rejected).toHaveLength(1);
  });

  it("lenient providerTemplates do not sink the plugin", async () => {
    plant("tpl", {
      ...valid,
      name: "tpl",
      providerTemplates: [{ broken: true }],
    });
    const found = await discoverPlugins(base!, { trusted: true });
    expect(found.has("tpl")).toBe(true);
  });
});

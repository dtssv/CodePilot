import { describe, expect, it } from "vitest";
import { parsePluginManifest } from "@codepilot/plugins/manifestSchema.js";

const base = {
  name: "test-plugin",
  description: "a test plugin",
  version: "1.0.0",
};

describe("plugin manifest strict validation", () => {
  it("accepts a minimal valid manifest", () => {
    const r = parsePluginManifest(JSON.stringify(base));
    expect(r.ok).toBe(true);
  });

  it("accepts precise hooks and mcpServers shapes", () => {
    const r = parsePluginManifest(
      JSON.stringify({
        ...base,
        hooks: { PreToolUse: [{ matcher: "*", command: "echo hi" }] },
        mcpServers: { srv: { command: "npx", args: ["srv"] } },
      }),
    );
    expect(r.ok).toBe(true);
  });

  it("rejects unknown hook event names — type-layer refusal", () => {
    const r = parsePluginManifest(
      JSON.stringify({
        ...base,
        hooks: { NotARealEvent: [{ matcher: "*", command: "x" }] },
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("invalid manifest");
  });

  it("rejects hook entries with no handler", () => {
    const r = parsePluginManifest(
      JSON.stringify({
        ...base,
        hooks: { PreToolUse: [{ matcher: "*" }] },
      }),
    );
    expect(r.ok).toBe(false);
  });

  it("rejects unknown top-level keys — typo'd permissions must never silently drop", () => {
    const r = parsePluginManifest(JSON.stringify({ ...base, permisions: ["hooks"] }));
    expect(r.ok).toBe(false);
  });

  it("rejects malformed mcp server entries", () => {
    const r = parsePluginManifest(
      JSON.stringify({
        ...base,
        mcpServers: { srv: { noCommand: true } },
      }),
    );
    expect(r.ok).toBe(false);
  });

  it("rejects invalid JSON with a readable reason", () => {
    const r = parsePluginManifest("{not json");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("invalid JSON");
  });

  it("rejects manifests missing required identity fields", () => {
    const r = parsePluginManifest(JSON.stringify({ name: "x" }));
    expect(r.ok).toBe(false);
  });
});

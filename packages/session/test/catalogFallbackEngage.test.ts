// Fallback engagement: when the catalog pipeline yields nothing (compiled
// binary without cache, offline, or corrupted state), consumers must surface
// the inlined seed rather than an empty list — an empty marketplace or an
// empty connector list in the shipped binary is the failure these pins prevent.
import { describe, expect, it, vi } from "vitest";

vi.mock("@codepilot/providers/remoteCatalog.js", () => ({
  loadCatalogDocument: async () => {
    throw new Error("simulated total catalog failure (no cache, no seed file, no network)");
  },
  mergeCatalogById: <T extends { id: string }>(base: readonly T[], overlay: readonly T[]): T[] => {
    const map = new Map<string, T>();
    for (const item of base) map.set(item.id, item);
    for (const item of overlay) if (item?.id) map.set(item.id, item);
    return [...map.values()];
  },
}));

describe("fallback engagement under total catalog failure", () => {
  it("mcp markets surface the inlined seed", async () => {
    const { listMcpMarkets } = await import("@codepilot/mcp/mcpRegistry.js");
    const markets = await listMcpMarkets();
    expect(markets.length).toBeGreaterThan(0);
  });

  it("plugin marketplace surfaces the inlined seed", async () => {
    const { listPluginMarket } = await import("@codepilot/plugins/marketplace.js");
    const entries = await listPluginMarket();
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((e) => typeof e.name === "string" && e.name.length > 0)).toBe(true);
  });
});

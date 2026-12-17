// Inlined offline seeds must mirror their bundled catalogs exactly: they are
// the compiled binary's only source when no cache exists, so drift means the
// binary ships stale or missing entries. Seed literals are read from the
// generated files — in dev the live catalogs load from disk, so comparing the
// runtime values would not exercise the seeds.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const readSeed = (rel: string): unknown => {
  const src = readFileSync(
    rel.startsWith("..") ? join(here, rel) : join(here, "..", "src", rel),
    "utf-8",
  );
  const eq = src.indexOf(" = ");
  expect(eq).toBeGreaterThan(-1);
  return JSON.parse(src.slice(eq + 3).trim().replace(/;\s*$/, ""));
};
const readCatalog = (name: string): unknown =>
  JSON.parse(readFileSync(join(here, "..", "catalog", name), "utf-8"));

describe("inlined catalog seeds mirror their catalogs", () => {
  it("connectors", () => {
    expect(readSeed(join("..", "..", "providers", "src", "connectorsSeed.ts"))).toEqual(
      (readCatalog("connectors.json") as { connectors: unknown }).connectors,
    );
  });
  it("mcp-markets", () => {
    expect(readSeed(join("..", "..", "mcp", "src", "mcpMarketsSeed.ts"))).toEqual(
      (readCatalog("mcp-markets.json") as { markets: unknown }).markets,
    );
  });
  it("search-engines", () => {
    expect(readSeed(join("..", "..", "tools", "src", "searchEnginesSeed.ts"))).toEqual(
      (readCatalog("search-engines.json") as { engines: unknown }).engines,
    );
  });
  it("plugins", () => {
    expect(readSeed(join("..", "..", "plugins", "src", "pluginsSeed.ts"))).toEqual(readCatalog("plugins.json"));
  });
});

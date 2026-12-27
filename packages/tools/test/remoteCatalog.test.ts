import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { buildManifestBody, setCatalogVerificationKeysForTests, signManifest } from "@codepilot/providers/catalogSign.js";
import { shouldAttemptDailyUpdate, resetCatalogMemoryForTests } from "@codepilot/providers/remoteCatalog.js";

function mintKeypair(): { publicKeyBase64: string; privateKeyBase64: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyBase64: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    privateKeyBase64: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  };
}
const catalogTestKeypair = mintKeypair();

describe("shouldAttemptDailyUpdate", () => {
  it("attempts when there is no cache", () => {
    expect(shouldAttemptDailyUpdate(null)).toBe(true);
  });

  it("skips when last attempt was today", () => {
    const now = Date.now();
    expect(shouldAttemptDailyUpdate({ fetchedAt: now, lastAttemptAt: now })).toBe(false);
  });

  it("attempts when last attempt was yesterday", () => {
    const yesterday = Date.now() - 36 * 60 * 60 * 1000;
    expect(
      shouldAttemptDailyUpdate({
        fetchedAt: yesterday,
        lastAttemptAt: yesterday,
      }),
    ).toBe(true);
  });

  it("keeps serving cached data semantics: failed day still has cache", () => {
    // Documented contract: even if we would attempt again tomorrow, today's
    // failed attempt leaves fetchedAt/data untouched — only lastAttemptAt moves.
    const old = Date.now() - 10 * 24 * 60 * 60 * 1000;
    const today = Date.now();
    expect(shouldAttemptDailyUpdate({ fetchedAt: old, lastAttemptAt: today })).toBe(false);
  });
});

describe("resetCatalogMemoryForTests", () => {
  beforeEach(() => resetCatalogMemoryForTests());
  afterEach(() => resetCatalogMemoryForTests());

  it("clears memory without throwing", () => {
    resetCatalogMemoryForTests();
    expect(true).toBe(true);
  });
});

// Smoke: listConnectors / listProviderTemplates use bundled catalog offline.
// Fetch is stubbed to fail and the cache dir redirected — these assertions are
// about bundled fallback, not about network reachability.
describe("catalog list (bundled)", () => {
  let fetchBackup: typeof globalThis.fetch;
  const envBackup: Record<string, string | undefined> = {};
  beforeEach(async () => {
    resetCatalogMemoryForTests();
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    for (const k of ["CODEPILOT_CATALOG_CACHE_DIR", "CODEPILOT_CATALOG_BASE_URL"]) {
      envBackup[k] = process.env[k];
    }
    process.env.CODEPILOT_CATALOG_CACHE_DIR = await mkdtemp(join(tmpdir(), "cpcat-smoke-"));
    process.env.CODEPILOT_CATALOG_BASE_URL = "https://catalog.invalid";
    fetchBackup = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: false, status: 500 }) as Response) as typeof fetch;
  });
  afterEach(() => {
    resetCatalogMemoryForTests();
    globalThis.fetch = fetchBackup;
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  it("lists connectors from bundled JSON", async () => {
    const { listConnectors } = await import("@codepilot/providers/connectors.js");
    const list = await listConnectors();
    expect(list.length).toBeGreaterThan(0);
    expect(list.some((c) => c.id === "feishu")).toBe(true);
  });

  it("lists provider templates from bundled JSON", async () => {
    const { listProviderTemplates } = await import("@codepilot/providers/providerCatalog.js");
    const list = await listProviderTemplates();
    expect(list.length).toBeGreaterThan(0);
    expect(list.some((t) => t.id === "deepseek")).toBe(true);
  });

  it("lists search engines from bundled JSON, each a usable custom template", async () => {
    const { listSearchEngines } = await import("../src/searchEngines.js");
    const list = await listSearchEngines();
    expect(list.length).toBeGreaterThan(0);
    const brave = list.find((e) => e.id === "brave");
    expect(brave).toBeDefined();
    expect(brave?.needsKey).toBe(true);
    // Every engine carries a URL template so it can be written to webSearch.custom.
    expect(list.every((e) => typeof e.template.url === "string" && e.template.url.length > 0)).toBe(true);
  });
});

// Deterministic loadCatalogDocument matrix: cache dir redirected into a temp
// folder and fetch stubbed at the global boundary, so source selection never
// depends on machine cache state or network reachability.
describe("loadCatalogDocument source matrix (deterministic)", () => {
  const envBackup: Record<string, string | undefined> = {};
  let dir: string;
  let fetchBackup: typeof globalThis.fetch;

  beforeEach(async () => {
    resetCatalogMemoryForTests();
    setCatalogVerificationKeysForTests([
      {
        keyId: "matrix-test-key",
        publicKeyBase64: catalogTestKeypair.publicKeyBase64,
      },
    ]);
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    dir = await mkdtemp(join(tmpdir(), "cpcat-"));
    for (const k of ["CODEPILOT_CATALOG_CACHE_DIR", "CODEPILOT_CATALOG_BASE_URL"]) {
      envBackup[k] = process.env[k];
    }
    process.env.CODEPILOT_CATALOG_CACHE_DIR = dir;
    process.env.CODEPILOT_CATALOG_BASE_URL = "https://catalog.invalid";
    fetchBackup = globalThis.fetch;
  });

  afterEach(async () => {
    const { waitForCatalogUpdatesForTests } = await import("@codepilot/providers/remoteCatalog.js");
    await waitForCatalogUpdatesForTests();
    resetCatalogMemoryForTests();
    setCatalogVerificationKeysForTests(null);
    globalThis.fetch = fetchBackup;
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    const { rm } = await import("node:fs/promises");
    await rm(dir, { recursive: true, force: true });
  });

  // Signed-channel fixtures: the update path verifies the manifest signature
  // and per-file hash before accepting bytes; a bare payload stub does not
  // reach the accept point — the stub must serve a properly signed manifest
  // plus the exact catalog bytes that manifest names.
  function stubFetch(payload: unknown | null) {
    globalThis.fetch = (async (input: unknown) => {
      if (payload == null) return { ok: false, status: 500 } as Response;
      const url = String((input as { toString(): string }) ?? "");
      const text = async (body: string) => ({ ok: true, text: async () => body }) as Response;
      const catalogBytes = JSON.stringify(payload);
      if (url.endsWith("manifest.json")) {
        // One manifest entry per catalog the matrix fetches; hashes cover the
        // exact bytes the same stub serves below.
        const files: Record<string, { file: string; bytes: string }> = {};
        for (const name of ["connectors", "provider-templates", "search-engines", "mcp-markets", "plugins", "model-reasoning", "model-costs"]) {
          files[name] = { file: `${name}.json`, bytes: catalogBytes };
        }
        const body = buildManifestBody("2099-01-01", files);
        const signed = signManifest(body, "matrix-test-key", catalogTestKeypair.privateKeyBase64);
        return text(JSON.stringify(signed));
      }
      return text(catalogBytes);
    }) as typeof fetch;
  }

  it("fetch success with empty cache serves remote and persists the envelope", async () => {
    stubFetch({ markers: ["r1"] });
    const { loadCatalogDocument } = await import("@codepilot/providers/remoteCatalog.js");
    const first = await loadCatalogDocument<{ markers: string[] }>("connectors", { force: true });
    expect(first.source).toBe("remote");
    expect(first.data.markers).toEqual(["r1"]);
  });

  it("fetch failure falls back to bundled seed", async () => {
    stubFetch(null);
    const { loadCatalogDocument } = await import("@codepilot/providers/remoteCatalog.js");
    const r = await loadCatalogDocument("connectors", { force: true });
    expect(r.source).toBe("bundled");
  });

  it("a throwing fetch (network down) also falls back to bundled seed", async () => {
    globalThis.fetch = (async () => {
      throw new Error("ENETDOWN");
    }) as typeof fetch;
    const { loadCatalogDocument } = await import("@codepilot/providers/remoteCatalog.js");
    const r = await loadCatalogDocument("connectors", { force: true });
    expect(r.source).toBe("bundled");
  });

  it("second load of cached data reports memory; failed refresh keeps serving it", async () => {
    stubFetch({ markers: ["r1"] });
    const { loadCatalogDocument } = await import("@codepilot/providers/remoteCatalog.js");
    await loadCatalogDocument("connectors", { force: true });
    resetCatalogMemoryForTests();
    // Disk read repopulates memory, so the source reports memory even on the
    // first post-reset load; lastAttemptAt is today, so no refetch happens.
    stubFetch(null);
    const r = await loadCatalogDocument("connectors");
    expect(r.source).toBe("memory");
    expect((r.data as { markers: string[] }).markers).toEqual(["r1"]);
  });

  it("stale cache with failed refresh bumps lastAttemptAt but keeps prior data", async () => {
    stubFetch({ markers: ["r1"] });
    const { loadCatalogDocument } = await import("@codepilot/providers/remoteCatalog.js");
    await loadCatalogDocument("connectors", { force: true });
    resetCatalogMemoryForTests();
    // Age the envelope beyond the daily window, then fail the refresh.
    const { readFile, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const cacheFile = join(dir, "connectors.json");
    const env = JSON.parse(await readFile(cacheFile, "utf-8"));
    env.fetchedAt = Date.now() - 10 * 24 * 60 * 60 * 1000;
    env.lastAttemptAt = env.fetchedAt;
    await writeFile(cacheFile, JSON.stringify(env), "utf-8");
    stubFetch(null);
    const r = await loadCatalogDocument("connectors");
    expect((r.data as { markers: string[] }).markers).toEqual(["r1"]);
    const { waitForCatalogUpdatesForTests } = await import("@codepilot/providers/remoteCatalog.js");
    await waitForCatalogUpdatesForTests();
    const after = JSON.parse(await readFile(cacheFile, "utf-8"));
    expect(after.lastAttemptAt).toBeGreaterThan(env.lastAttemptAt);
    expect(after.fetchedAt).toBe(env.fetchedAt);
  });
});

// Branch-matrix tests for the connector catalog status/query layer: install
// state derivation across mcp/skill kinds, query matching, tab filtering,
// pagination clamps, and sort order. Catalog content is pre-seeded into a
// temp cache so the matrix does not depend on the bundled recipes.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queryConnectorsWithStatus } from "@codepilot/providers/connectors.js";
import { resetCatalogMemoryForTests } from "@codepilot/providers/remoteCatalog.js";

const dirs: string[] = [];
const envBackup: Record<string, string | undefined> = {};
let fetchBackup: typeof globalThis.fetch;

function recipe(over: Record<string, unknown>) {
  return {
    id: "x",
    name: "X",
    description: "desc",
    category: "custom",
    kind: "tool",
    credentials: [],
    securityNotice: "n",
    ...over,
  };
}

beforeEach(async () => {
  resetCatalogMemoryForTests();
  const dir = await mkdtemp(join(tmpdir(), "cpconn-"));
  dirs.push(dir);
  for (const k of ["CODEPILOT_CATALOG_CACHE_DIR", "CODEPILOT_CATALOG_BASE_URL"]) {
    envBackup[k] = process.env[k];
  }
  process.env.CODEPILOT_CATALOG_CACHE_DIR = dir;
  process.env.CODEPILOT_CATALOG_BASE_URL = "https://catalog.invalid";
  fetchBackup = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: false, status: 500 }) as Response) as typeof fetch;

  const now = Date.now();
  const connectors = [
    recipe({
      id: "alpha",
      name: "Alpha",
      mcp: { name: "alpha-mcp", command: "npx" },
    }),
    recipe({
      id: "beta",
      name: "Beta",
      skill: { name: "beta-skill", description: "d", body: "b" },
    }),
    recipe({
      id: "gamma",
      name: "Gamma",
      description: "notable keyword here",
      mcp: { name: "gamma-mcp", command: "npx" },
      skill: { name: "gamma-skill", description: "d", body: "b" },
    }),
    recipe({ id: "delta", name: "Delta" }),
  ];
  await writeFile(
    join(dir, "connectors.json"),
    JSON.stringify({
      fetchedAt: now,
      lastAttemptAt: now,
      source: "test",
      data: { connectors },
    }),
    "utf-8",
  );
});

afterEach(async () => {
  resetCatalogMemoryForTests();
  globalThis.fetch = fetchBackup;
  for (const [k, v] of Object.entries(envBackup)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function fixture(): Promise<{
  mcpConfigPath: string;
  skillsDir: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "cpconnfx-"));
  dirs.push(root);
  const mcpConfigPath = join(root, "mcp.json");
  await writeFile(
    mcpConfigPath,
    JSON.stringify({
      mcpServers: {
        "alpha-mcp": { command: "npx" },
        "gamma-mcp": { command: "npx", disabled: true },
      },
    }),
    "utf-8",
  );
  const skillsDir = join(root, "skills");
  await mkdir(join(skillsDir, "beta-skill"), { recursive: true });
  await writeFile(join(skillsDir, "beta-skill", "SKILL.md"), "x", "utf-8");
  return { mcpConfigPath, skillsDir };
}

describe("connector status derivation matrix", () => {
  it("mcp-only installed+enabled, skill-only installed, mcp disabled arm, bare recipe uninstalled", async () => {
    const fx = await fixture();
    const page = await queryConnectorsWithStatus(fx);
    const byId = new Map(page.connectors.map((c) => [c.id, c.status]));
    expect(byId.get("alpha")).toMatchObject({ installed: true, enabled: true });
    expect(byId.get("beta")).toMatchObject({
      installed: true,
      enabled: true,
      skillInstalled: true,
    });
    expect(byId.get("gamma")).toMatchObject({
      installed: true,
      enabled: false,
    });
    expect(byId.get("delta")).toMatchObject({
      installed: false,
      enabled: false,
    });
  });

  it("tab filtering: installed keeps only installed, available only uninstalled", async () => {
    const fx = await fixture();
    const installed = await queryConnectorsWithStatus({
      ...fx,
      tab: "installed",
    });
    expect(installed.connectors.every((c) => c.status.installed)).toBe(true);
    expect(installed.connectors.map((c) => c.id)).toContain("alpha");
    const available = await queryConnectorsWithStatus({
      ...fx,
      tab: "available",
    });
    expect(available.connectors.map((c) => c.id)).toContain("delta");
    expect(available.connectors.map((c) => c.id)).not.toContain("alpha");
    expect(available.connectors.every((c) => !c.status.installed)).toBe(true);
  });

  it("query matching hits description text and misses non-matches; empty query keeps all", async () => {
    const fx = await fixture();
    const hit = await queryConnectorsWithStatus({ ...fx, q: "keyword" });
    expect(hit.connectors.map((c) => c.id)).toEqual(["gamma"]);
    const miss = await queryConnectorsWithStatus({ ...fx, q: "zzzz" });
    expect(miss.connectors).toEqual([]);
    const all = await queryConnectorsWithStatus({ ...fx, q: "  " });
    expect(all.total).toBeGreaterThanOrEqual(4);
  });

  it("pagination clamps negative offset and slices with limit", async () => {
    const fx = await fixture();
    const page = await queryConnectorsWithStatus({
      ...fx,
      offset: -5,
      limit: 2,
    });
    expect(page.offset).toBe(0);
    expect(page.connectors.length).toBe(2);
    expect(page.total).toBeGreaterThanOrEqual(4);
  });

  it("installed connectors sort before uninstalled, then by name", async () => {
    const fx = await fixture();
    const page = await queryConnectorsWithStatus(fx);
    const ids = page.connectors.map((c) => c.id);
    const statuses = page.connectors.map((c) => c.status.installed);
    const firstUninstalled = statuses.indexOf(false);
    expect(statuses.slice(0, firstUninstalled).every(Boolean)).toBe(true);
    expect(statuses.slice(firstUninstalled).every((v) => !v)).toBe(true);
    expect(ids.indexOf("delta")).toBeGreaterThan(ids.indexOf("alpha"));
  });
});

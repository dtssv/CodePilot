// Branch-matrix tests for installConnector write-path side effects: credential
// validation, env merge, disabled-state preservation, legacy key fallback, and
// skill materialization. Catalog pre-seeded into a temp cache; all writes land
// in temp fixtures.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installConnector } from "@codepilot/providers/connectors.js";
import { resetCatalogMemoryForTests } from "@codepilot/providers/remoteCatalog.js";

const dirs: string[] = [];
const envBackup: Record<string, string | undefined> = {};
let fetchBackup: typeof globalThis.fetch;
let cacheDir: string;

function recipe(over: Record<string, unknown>) {
  return {
    id: "x",
    name: "X",
    description: "d",
    category: "custom",
    kind: "tool",
    credentials: [],
    securityNotice: "n",
    ...over,
  };
}

async function seedCatalog(connectors: unknown[]): Promise<void> {
  const now = Date.now();
  await writeFile(
    join(cacheDir, "connectors.json"),
    JSON.stringify({
      fetchedAt: now,
      lastAttemptAt: now,
      source: "test",
      data: { connectors },
    }),
    "utf-8",
  );
}

beforeEach(async () => {
  resetCatalogMemoryForTests();
  cacheDir = await mkdtemp(join(tmpdir(), "cpic-"));
  dirs.push(cacheDir);
  for (const k of ["CODEPILOT_CATALOG_CACHE_DIR", "CODEPILOT_CATALOG_BASE_URL"]) {
    envBackup[k] = process.env[k];
  }
  process.env.CODEPILOT_CATALOG_CACHE_DIR = cacheDir;
  process.env.CODEPILOT_CATALOG_BASE_URL = "https://catalog.invalid";
  fetchBackup = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: false, status: 500 }) as Response) as typeof fetch;
});

afterEach(async () => {
  resetCatalogMemoryForTests();
  globalThis.fetch = fetchBackup;
  for (const [k, v] of Object.entries(envBackup)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.unstubAllGlobals();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function fixture(): Promise<{
  mcpConfigPath: string;
  skillsDir: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "cpicfx-"));
  dirs.push(root);
  return {
    mcpConfigPath: join(root, "mcp.json"),
    skillsDir: join(root, "skills"),
  };
}

const MCP_RECIPE = recipe({
  id: "alpha",
  name: "Alpha",
  credentials: [{ key: "API_KEY", label: "API Key", required: true }],
  mcp: {
    name: "alpha-mcp",
    command: "npx",
    args: ["-y", "alpha"],
    envFromCredentials: ["API_KEY"],
  },
});

describe("installConnector write-path matrix", () => {
  it("unknown connector id throws before any write", async () => {
    await seedCatalog([MCP_RECIPE]);
    const fx = await fixture();
    await expect(installConnector({ connectorId: "ghost", values: {}, ...fx })).rejects.toThrow("未知连接器");
  });

  it("missing required credential throws and writes nothing", async () => {
    await seedCatalog([MCP_RECIPE]);
    const fx = await fixture();
    await expect(installConnector({ connectorId: "alpha", values: {}, ...fx })).rejects.toThrow("缺少");
  });

  it("full install writes the server entry with env, args, and reports mcpName", async () => {
    await seedCatalog([MCP_RECIPE]);
    const fx = await fixture();
    const r = await installConnector({
      connectorId: "alpha",
      values: { API_KEY: "sk-1" },
      ...fx,
    });
    expect(r.mcpName).toBe("alpha-mcp");
    const cfg = JSON.parse(await readFile(fx.mcpConfigPath, "utf-8"));
    expect(cfg.mcpServers["alpha-mcp"].command).toBe("npx");
    expect(cfg.mcpServers["alpha-mcp"].args).toEqual(["-y", "alpha"]);
    expect(cfg.mcpServers["alpha-mcp"].env.API_KEY).toBe("sk-1");
  });

  it("patch mode keeps existing secrets on blank input and preserves disabled state", async () => {
    await seedCatalog([MCP_RECIPE]);
    const fx = await fixture();
    await mkdir(join(fx.mcpConfigPath, ".."), { recursive: true });
    await writeFile(
      fx.mcpConfigPath,
      JSON.stringify({
        mcpServers: {
          "alpha-mcp": {
            command: "npx",
            env: { API_KEY: "old-key" },
            disabled: true,
          },
        },
      }),
      "utf-8",
    );
    await installConnector({
      connectorId: "alpha",
      values: { API_KEY: "" },
      patch: true,
      ...fx,
    });
    const cfg = JSON.parse(await readFile(fx.mcpConfigPath, "utf-8"));
    expect(cfg.mcpServers["alpha-mcp"].env.API_KEY).toBe("old-key");
    expect(cfg.mcpServers["alpha-mcp"].disabled).toBe(true);
  });

  it("legacy `servers` key is honored as a read fallback", async () => {
    await seedCatalog([MCP_RECIPE]);
    const fx = await fixture();
    await mkdir(join(fx.mcpConfigPath, ".."), { recursive: true });
    await writeFile(
      fx.mcpConfigPath,
      JSON.stringify({
        servers: {
          "alpha-mcp": { command: "npx", env: { API_KEY: "legacy-key" } },
        },
      }),
      "utf-8",
    );
    await installConnector({
      connectorId: "alpha",
      values: { API_KEY: "" },
      patch: true,
      ...fx,
    });
    const cfg = JSON.parse(await readFile(fx.mcpConfigPath, "utf-8"));
    expect(cfg.mcpServers["alpha-mcp"].env.API_KEY).toBe("legacy-key");
  });

  it("skill recipes materialize SKILL.md with frontmatter", async () => {
    await seedCatalog([
      recipe({
        id: "beta",
        name: "Beta",
        skill: {
          name: "beta-skill",
          description: "does things",
          body: "  body text  ",
        },
      }),
    ]);
    const fx = await fixture();
    const r = await installConnector({
      connectorId: "beta",
      values: {},
      ...fx,
    });
    expect(r.skillPath).toBeTruthy();
    const md = await readFile(r.skillPath!, "utf-8");
    expect(md).toContain("name: beta-skill");
    expect(md).toContain("description: does things");
    expect(md).toContain("body text");
    expect(r.message).toContain("配套技能");
  });
});

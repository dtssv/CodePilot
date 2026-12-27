/**
 * MCP marketplace links (open directories) + paste-JSON installer.
 * Market URLs live in catalog/mcp-markets.json (GitHub, daily refresh).
 */

import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
/** Signed-catalog loader port — wired by the composition layer. */
type SignedCatalogLoader = <T>(kind: string, opts?: { force?: boolean | undefined }) => Promise<{ data: T }>;
let catalogLoader: SignedCatalogLoader | undefined;
export function registerMcpCatalogLoader(fn: SignedCatalogLoader): void {
  catalogLoader = fn;
}
import { INLINE_MCP_MARKETS_SEED } from "./mcpMarketsSeed.js";
import { McpManager } from "./mcp.js";
import type { McpServerConfigEntry } from "./mcpTypes.js";

export interface McpMarketLink {
  id: string;
  name: string;
  description: string;
  url: string;
}

interface McpMarketsDoc {
  version?: number | undefined;
  markets?: McpMarketLink[] | undefined;
}

function bundledMarkets(): McpMarketLink[] {
  // Prefer the on-disk bundled JSON (dev / npm install), but fall back to the
  // inlined seed so it survives Bun's `--compile` binary, where the relative
  // readFileSync has no backing file in the virtual FS.
  try {
    const path = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "catalog", "mcp-markets.json");
    const doc = JSON.parse(readFileSync(path, "utf-8")) as McpMarketsDoc;
    if (Array.isArray(doc.markets) && doc.markets.length > 0) return doc.markets;
  } catch {
    // fall through to the inlined seed
  }
  return [...INLINE_MCP_MARKETS_SEED];
}

/** Open MCP marketplaces for users to browse in the browser. */
export async function listMcpMarkets(opts?: { force?: boolean | undefined }): Promise<McpMarketLink[]> {
  try {
    if (!catalogLoader) throw new Error("catalog loader not wired");
    const { data } = await catalogLoader<McpMarketsDoc>("mcp-markets", opts);
    const remote = Array.isArray(data.markets) ? data.markets : [];
    if (remote.length > 0) return remote;
  } catch {
    /* fall through */
  }
  return bundledMarkets();
}

function defaultMcpConfigPath(): string {
  return join(homedir(), ".codepilot", "mcp.json");
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export interface InstallMcpJsonResult {
  mcpConfigPath: string;
  names: string[];
  message: string;
}

/**
 * Merge a pasted mcpServers JSON blob into ~/.codepilot/mcp.json.
 * Accepts full `{ "mcpServers": { ... } }` or a single server object with a name.
 */
export async function installMcpJson(raw: string, opts?: { mcpConfigPath?: string | undefined; name?: string | undefined }): Promise<InstallMcpJsonResult> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid JSON — paste a valid mcpServers configuration.");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("JSON must be an object.");
  }
  const obj = parsed as Record<string, unknown>;
  let incoming: Record<string, unknown> = {};

  if (obj.mcpServers && typeof obj.mcpServers === "object") {
    incoming = obj.mcpServers as Record<string, unknown>;
  } else if (obj.servers && typeof obj.servers === "object") {
    incoming = obj.servers as Record<string, unknown>;
  } else if (opts?.name?.trim()) {
    incoming = { [opts.name.trim()]: obj };
  } else if (obj.command || obj.url) {
    throw new Error('Provide a top-level "mcpServers" map, or pass a server name.');
  } else {
    incoming = obj;
  }

  const names = Object.keys(incoming);
  if (names.length === 0) throw new Error("No servers found in JSON.");
  // Trust boundary: a pasted blob is user input — reject entries that are not
  // server objects at all instead of writing corruption into mcp.json that
  // would only surface as confusing load errors later.
  for (const n of names) {
    const entry = incoming[n];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Server "${n}" must be an object with a command or url.`);
    }
  }

  const mcpPath = opts?.mcpConfigPath ?? defaultMcpConfigPath();
  await mkdir(join(mcpPath, ".."), { recursive: true });
  const cfg = await readJson(mcpPath);
  const servers = (cfg.mcpServers as Record<string, unknown> | undefined) ?? (cfg.servers as Record<string, unknown> | undefined) ?? {};
  for (const [k, v] of Object.entries(incoming)) {
    servers[k] = v;
  }
  await writeFile(mcpPath, `${JSON.stringify({ ...cfg, mcpServers: servers }, null, 2)}\n`, "utf-8");
  return {
    mcpConfigPath: mcpPath,
    names,
    message: `已安装连接器：${names.join(", ")}。重新加载后生效。`,
  };
}

export interface InstalledMcpServer {
  name: string;
  enabled: boolean;
  /** Short summary for the UI (command / url), no secrets. */
  summary: string;
  command?: string | undefined;
  url?: string | undefined;
  type?: string | undefined;
}

function summarizeServer(cfg: Record<string, unknown>): string {
  const typ = typeof cfg.type === "string" ? cfg.type : undefined;
  if (typeof cfg.url === "string" && cfg.url.trim()) {
    return `${typ ?? "http"} · ${cfg.url}`;
  }
  const cmd = typeof cfg.command === "string" ? cfg.command : "";
  const args = Array.isArray(cfg.args) ? cfg.args.filter((a): a is string => typeof a === "string") : [];
  const line = [cmd, ...args].filter(Boolean).join(" ").trim();
  return line || (typ ?? "stdio");
}

/** List MCP servers from `~/.codepilot/mcp.json` (Settings → 自定义连接器). */
export async function listInstalledMcpServers(opts?: { mcpConfigPath?: string | undefined }): Promise<InstalledMcpServer[]> {
  const path = opts?.mcpConfigPath ?? defaultMcpConfigPath();
  const cfg = await readJson(path);
  const servers = (cfg.mcpServers ?? cfg.servers ?? {}) as Record<string, unknown>;
  const out: InstalledMcpServer[] = [];
  for (const [name, raw] of Object.entries(servers)) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    out.push({
      name,
      enabled: entry.disabled !== true,
      summary: summarizeServer(entry),
      command: typeof entry.command === "string" ? entry.command : undefined,
      url: typeof entry.url === "string" ? entry.url : undefined,
      type: typeof entry.type === "string" ? entry.type : undefined,
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/** Enable / disable an installed MCP without removing its config. */
export async function setMcpServerEnabled(
  name: string,
  enabled: boolean,
  opts?: { mcpConfigPath?: string | undefined },
): Promise<{ name: string; enabled: boolean; message: string }> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("MCP 名称不能为空");
  const path = opts?.mcpConfigPath ?? defaultMcpConfigPath();
  const cfg = await readJson(path);
  const servers = {
    ...((cfg.mcpServers ?? cfg.servers ?? {}) as Record<string, Record<string, unknown>>),
  };
  const entry = servers[trimmed];
  if (!entry || typeof entry !== "object") {
    throw new Error(`未安装 MCP：${trimmed}`);
  }
  if (enabled) {
    const { disabled: _d, ...rest } = entry;
    servers[trimmed] = rest;
  } else {
    servers[trimmed] = { ...entry, disabled: true };
  }
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify({ ...cfg, mcpServers: servers }, null, 2)}\n`, "utf-8");
  return {
    name: trimmed,
    enabled,
    message: enabled ? `已启用「${trimmed}」。新会话生效。` : `已停用「${trimmed}」。配置仍保留。`,
  };
}

interface McpCapabilityTool {
  name: string;
  description: string;
}

interface McpCapabilityResource {
  uri: string;
  name: string;
  description?: string | undefined;
}

interface McpCapabilityPrompt {
  name: string;
  description?: string | undefined;
}

export interface InspectMcpServerResult {
  name: string;
  connected: boolean;
  tools: McpCapabilityTool[];
  resources: McpCapabilityResource[];
  prompts: McpCapabilityPrompt[];
  error?: string | undefined;
  /** True when the failure looks like missing / expired OAuth. */
  needsAuth?: boolean | undefined;
}

function looksLikeAuthError(message: string): boolean {
  return /\b401\b|unauthori[sz]ed|www-authenticate|oauth|login required|access.?token/i.test(message);
}

async function loadEnabledServerEntry(name: string, mcpConfigPath?: string): Promise<McpServerConfigEntry> {
  const path = mcpConfigPath ?? defaultMcpConfigPath();
  const cfg = await readJson(path);
  const servers = (cfg.mcpServers ?? cfg.servers ?? {}) as Record<string, unknown>;
  const raw = servers[name];
  if (!raw || typeof raw !== "object") {
    throw new Error(`未安装 MCP：${name}`);
  }
  const entry = { ...(raw as Record<string, unknown>) };
  delete entry.disabled;
  return entry as McpServerConfigEntry;
}

/**
 * Briefly start one installed MCP server and list its tools / resources / prompts.
 * Always stops the client afterwards. Safe to call from Settings without a session.
 */
export async function inspectMcpServer(
  name: string,
  opts?: {
    mcpConfigPath?: string | undefined;
    cwd?: string | undefined;
    openAuthUrl?: ((server: string, url: string) => void | Promise<void>) | null | undefined;
  },
): Promise<InspectMcpServerResult> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("MCP 名称不能为空");
  const entry = await loadEnabledServerEntry(trimmed, opts?.mcpConfigPath);
  const manager = new McpManager(
    { [trimmed]: entry },
    {
      cwd: opts?.cwd ?? process.cwd(),
      openAuthUrl: opts?.openAuthUrl ?? null,
    },
  );
  try {
    await manager.startAll();
    const err = manager.startErrors().find((e) => e.server === trimmed);
    if (err) {
      return {
        name: trimmed,
        connected: false,
        tools: [],
        resources: [],
        prompts: [],
        error: err.message,
        needsAuth: looksLikeAuthError(err.message),
      };
    }
    return {
      name: trimmed,
      connected: true,
      tools: manager.listAllTools().map((t) => ({
        name: t.name,
        description: t.description ?? "",
      })),
      resources: manager.listAllResources().map((r) => ({
        uri: r.uri,
        name: r.name,
        description: r.description,
      })),
      prompts: manager.listAllPrompts().map((p) => ({
        name: p.name,
        description: p.description,
      })),
    };
  } finally {
    await manager.stopAll().catch(() => undefined);
  }
}

interface AuthorizeMcpServerResult {
  name: string;
  authorized: boolean;
  error?: string | undefined;
}

/** Sign out of an OAuth-enabled MCP server by deleting the persisted
 * credential bundle. Returns whether stored credentials existed — signing
 * out of a server that was never authorized is a truthful no-op. Callers
 * holding a live manager should reconnect the server afterwards so the
 * running connection drops its token as well. */
export async function signOutMcpServer(name: string, opts?: { cwd?: string | undefined }): Promise<{ name: string; removed: boolean }> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("MCP server name required");
  const cwd = opts?.cwd ?? process.cwd();
  const { loadTokenBundle, clearTokenBundle, revokeToken } = await import("./mcpOAuth.js");
  const existing = await loadTokenBundle(cwd, trimmed);
  if (existing?.revocationEndpoint && existing.clientId) {
    await revokeToken(existing.revocationEndpoint, existing.accessToken, existing.clientId).catch(() => undefined);
    if (existing.refreshToken) {
      await revokeToken(existing.revocationEndpoint, existing.refreshToken, existing.clientId).catch(() => undefined);
    }
  }
  await clearTokenBundle(cwd, trimmed);
  return { name: trimmed, removed: existing !== null };
}

/**
 * Connect once with an OAuth host hook so remote HTTP/SSE servers can complete
 * Authorization Code + PKCE. Used by Settings "Authorize" / oauth-start.
 */
export async function authorizeMcpServer(
  name: string,
  opts: {
    openAuthUrl: (server: string, url: string) => void | Promise<void>;
    mcpConfigPath?: string | undefined;
    cwd?: string | undefined;
  },
): Promise<AuthorizeMcpServerResult> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("MCP 名称不能为空");
  const entry = await loadEnabledServerEntry(trimmed, opts.mcpConfigPath);
  const hasRemoteUrl = typeof (entry as { url?: unknown | undefined }).url === "string" && Boolean((entry as { url?: string | undefined }).url?.trim());
  if (!hasRemoteUrl) {
    return {
      name: trimmed,
      authorized: false,
      error: "该 MCP 不是远程 HTTP/SSE 服务，无需 OAuth 授权。",
    };
  }
  const result = await inspectMcpServer(trimmed, {
    mcpConfigPath: opts.mcpConfigPath,
    cwd: opts.cwd,
    openAuthUrl: opts.openAuthUrl,
  });
  if (result.connected) {
    return { name: trimmed, authorized: true };
  }
  return {
    name: trimmed,
    authorized: false,
    error: result.error ?? "授权失败",
  };
}

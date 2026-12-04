// Enable/disable persistence for MCP servers. The toggle is written to the
// file that defines the server — highest-precedence layer first — mirroring
// the merge order in config/load.ts: project .mcp.json and repo config beat
// user-level files. All unrelated content in the file is preserved; only the
// one server's `disabled` key is added or removed.

import { existsSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { homedir } from "node:os";

export interface McpToggleResult {
  name: string;
  enabled: boolean;
  /** Absolute path of the file that was written. */
  path: string;
}

interface CandidateFile {
  path: string;
  /** config.json files carry the map under `mcpServers`; the dedicated MCP
   * files accept either `mcpServers` or the legacy `servers` key. */
  kind: "config" | "mcp";
}

function candidateFiles(cwd: string): CandidateFile[] {
  const home = homedir();
  return [
    { path: join(cwd, ".mcp.json"), kind: "mcp" },
    { path: join(cwd, ".codepilot", "config.json"), kind: "config" },
    { path: join(home, ".codepilot", "mcp.json"), kind: "mcp" },
    { path: join(home, ".codepilot", "config.json"), kind: "config" },
  ];
}

function serverMapOf(
  doc: Record<string, unknown>,
  kind: CandidateFile["kind"],
): { map: Record<string, unknown>; key: "mcpServers" | "servers" } | null {
  const direct = doc.mcpServers;
  if (direct && typeof direct === "object") {
    return { map: direct as Record<string, unknown>, key: "mcpServers" };
  }
  if (kind === "mcp") {
    const legacy = doc.servers;
    if (legacy && typeof legacy === "object") {
      return { map: legacy as Record<string, unknown>, key: "servers" };
    }
  }
  return null;
}

/** Flip one server's `disabled` flag in the highest-precedence file that
 * defines it. Throws when no config file defines the server (e.g. it comes
 * from env or caller overrides, which are not file-backed). */
export async function setMcpServerEnabledInConfig(
  cwd: string,
  name: string,
  enabled: boolean,
): Promise<McpToggleResult> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("empty MCP server name");
  for (const candidate of candidateFiles(cwd)) {
    if (!existsSync(candidate.path)) continue;
    let doc: Record<string, unknown>;
    try {
      doc = JSON.parse(await readFile(candidate.path, "utf-8")) as Record<string, unknown>;
    } catch {
      continue;
    }
    const found = serverMapOf(doc, candidate.kind);
    if (!found) continue;
    const entry = found.map[trimmed];
    if (!entry || typeof entry !== "object") continue;
    const next = { ...(entry as Record<string, unknown>) };
    if (enabled) delete next.disabled;
    else next.disabled = true;
    found.map[trimmed] = next;
    await mkdir(dirname(candidate.path), { recursive: true });
    await writeFile(candidate.path, JSON.stringify(doc, null, 2) + "\n", "utf-8");
    return { name: trimmed, enabled, path: candidate.path };
  }
  throw new Error(
    `MCP server "${trimmed}" is not defined in any config file — it may come from an environment or caller override`,
  );
}

/** Write one tool's `toolExposure` override inside its server entry —
 * same file-targeting and preservation rules as the server-level write.
 * `undefined` removes the key, and the map itself when it turns empty. */
export async function setMcpToolExposureInConfig(
  cwd: string,
  name: string,
  tool: string,
  exposure: "direct" | "codemode" | "deferred" | "hidden" | undefined,
): Promise<{ name: string; path: string }> {
  const trimmed = name.trim();
  const toolName = tool.trim();
  if (!trimmed) throw new Error("empty MCP server name");
  if (!toolName) throw new Error("empty tool name");
  for (const candidate of candidateFiles(cwd)) {
    if (!existsSync(candidate.path)) continue;
    let doc: Record<string, unknown>;
    try {
      doc = JSON.parse(await readFile(candidate.path, "utf-8")) as Record<string, unknown>;
    } catch {
      continue;
    }
    const found = serverMapOf(doc, candidate.kind);
    if (!found) continue;
    const entry = found.map[trimmed];
    if (!entry || typeof entry !== "object") continue;
    const next = { ...(entry as Record<string, unknown>) };
    const map = { ...((next.toolExposure as Record<string, unknown> | undefined) ?? {}) };
    if (exposure === undefined) delete map[toolName];
    else map[toolName] = exposure;
    if (Object.keys(map).length === 0) delete next.toolExposure;
    else next.toolExposure = map;
    found.map[trimmed] = next;
    await mkdir(dirname(candidate.path), { recursive: true });
    await writeFile(candidate.path, JSON.stringify(doc, null, 2) + "\n", "utf-8");
    return { name: trimmed, path: candidate.path };
  }
  throw new Error(
    `MCP server "${trimmed}" is not defined in any config file — it may come from an environment or caller override`,
  );
}

/** Read the effective `disabled` state per server from the merged config,
 * including servers the running manager skipped at startup. */
export function disabledServerNames(
  mcpServers: Record<string, unknown> | undefined,
): Set<string> {
  const out = new Set<string>();
  if (!mcpServers) return out;
  for (const [name, raw] of Object.entries(mcpServers)) {
    if (raw && typeof raw === "object" && (raw as { disabled?: unknown }).disabled === true) {
      out.add(name);
    }
  }
  return out;
}

/** Write one server's `exposure` to the highest-precedence file that defines
 * it — same file-targeting and preservation rules as the enable/disable
 * toggle. `undefined` removes the key (back to the codemode default). */
export async function setMcpServerExposureInConfig(
  cwd: string,
  name: string,
  exposure: "direct" | "codemode" | "deferred" | "hidden" | undefined,
): Promise<{ name: string; path: string }> {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("empty MCP server name");
  for (const candidate of candidateFiles(cwd)) {
    if (!existsSync(candidate.path)) continue;
    let doc: Record<string, unknown>;
    try {
      doc = JSON.parse(await readFile(candidate.path, "utf-8")) as Record<string, unknown>;
    } catch {
      continue;
    }
    const found = serverMapOf(doc, candidate.kind);
    if (!found) continue;
    const entry = found.map[trimmed];
    if (!entry || typeof entry !== "object") continue;
    const next = { ...(entry as Record<string, unknown>) };
    if (exposure === undefined) delete next.exposure;
    else next.exposure = exposure;
    found.map[trimmed] = next;
    await mkdir(dirname(candidate.path), { recursive: true });
    await writeFile(candidate.path, JSON.stringify(doc, null, 2) + "\n", "utf-8");
    return { name: trimmed, path: candidate.path };
  }
  throw new Error(
    `MCP server "${trimmed}" is not defined in any config file — it may come from an environment or caller override`,
  );
}

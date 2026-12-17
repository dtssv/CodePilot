// Project-MCP trust composition: the ForCwd wrappers load the effective
// config in the composition layer and delegate the trust mechanics to the
// leaf. The session binding machinery lives in `@codepilot/toolkernel/mcpSessionBind.js`.

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { projectStatePath } from "@codepilot/paths/projectState.js";
import {
  listProjectMcpServers,
  approveProjectMcpServer,
  type ProjectMcpServer,
} from "@codepilot/mcp/mcpTrust.js";
import { loadConfigWithSources } from "../config/config.js";
import { projectSourcedMcpServerNames, mcpTrustFileForCwd } from "@codepilot/toolkernel/mcpSessionBind.js";

export * from "@codepilot/toolkernel/mcpSessionBind.js";
export { jsonSchemaToZod, compileJsonSchema } from "@codepilot/mcp/jsonSchema.js";
export type { ProjectMcpServer };


/** List project-sourced MCP servers for a workspace with their approval status.
 * Loads the effective (merged/interpolated) config so the hash matches what the
 * gate checks at session start. */
export async function listProjectMcpServersForCwd(cwd: string): Promise<ProjectMcpServer[]> {
  const projectNames = projectSourcedMcpServerNames(cwd);
  if (projectNames.size === 0) return [];
  const { config } = await loadConfigWithSources(cwd);
  const effective = (config.mcpServers ?? {}) as Record<string, Record<string, unknown>>;
  return listProjectMcpServers(projectNames, effective, mcpTrustFileForCwd(cwd));
}

/** Approve a project-sourced MCP server for a workspace at its current effective
 * config. Throws if the name is not project-sourced. */
export async function approveProjectMcpServerForCwd(cwd: string, name: string): Promise<void> {
  const projectNames = projectSourcedMcpServerNames(cwd);
  const { config } = await loadConfigWithSources(cwd);
  const effective = (config.mcpServers ?? {}) as Record<string, Record<string, unknown>>;
  await approveProjectMcpServer(name, projectNames, effective, mcpTrustFileForCwd(cwd));
}

/** Minimal structural view of the Session fields startMcp needs. Uses a
 * callback for the (private) tool registry to avoid a public type cycle. */

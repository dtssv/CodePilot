/**
 * Slash-command list/expand handlers. Split from handlers/workspace.ts.
 */

import { resolve } from "node:path";
import {
  discoverPlugins,
  discoverSlashCommands,
  expandMcpPromptCommand,
  findSlashCommand,
  listMcpPromptSlashCommands,
  pluginResourcePaths,
  renderCommandPrompt,
  sharedBuiltinCommands,
  type SlashCommand,
} from "@codepilot/core";
import { ErrorCode, RpcError } from "../../rpc.js";
import { assertCwdInGrantScope, assertInitialized, type ServerContext } from "../context.js";
import { type CommandInfoRpc, type CommandsExpandParams, type CommandsExpandResult, type CommandsListParams, type CommandsListResult } from "../wireTypes.js";
import { liveSessionForCwd } from "./workspaceShared.js";

/** List slash commands for the `/` menu: shared built-ins + project/user
 * markdown commands. Shared across every client surface — the TUI, web, and
 * IDE clients all render the same set. Client-only built-ins (exit, remote,
 * connect) are intentionally omitted (they live in the client). */
export async function handleCommandsList(ctx: ServerContext, params?: CommandsListParams): Promise<CommandsListResult> {
  assertInitialized(ctx);
  assertCwdInGrantScope(ctx, params?.cwd);
  const cwd = params?.cwd?.trim() ? resolve(params.cwd) : resolve(ctx.defaultCwd);
  const commands: CommandInfoRpc[] = sharedBuiltinCommands().map((c) => ({
    name: c.name,
    description: c.description,
    argumentHint: c.argumentHint,
    source: "builtin" as const,
    kind: c.kind,
  }));
  const warnings: string[] = [];
  try {
    const reserved = new Set(commands.map((c) => c.name));
    // Plugin command dirs: discovered fail-soft so a bad plugin never breaks
    // the `/` menu. Mapped to the "user" RPC source to avoid a wire-type change.
    let extraDirs: string[] = [];
    try {
      const plugins = await discoverPlugins(cwd);
      extraDirs = pluginResourcePaths(plugins).commands;
    } catch {
      /* plugin discovery is best-effort; fall back to project/user commands */
    }
    const session = liveSessionForCwd(ctx, cwd);
    const discovered = await discoverSlashCommands(cwd, {
      reservedNames: reserved,
      extraDirs,
      ...(session?.meta ? { trusted: (await session.meta.getProjectTrust()).trusted } : {}),
    });
    for (const c of discovered.commands) {
      commands.push({
        name: c.name,
        description: c.description,
        argumentHint: c.argumentHint,
        // Markdown commands keep their true source (project / user / plugin);
        // they always expand into a model turn, so kind is "prompt".
        source: c.source,
        kind: "prompt",
      });
    }
    warnings.push(...discovered.warnings);
    // MCP prompts as dynamic slash commands (live from a session's manager).
    const taken = new Set(commands.map((c) => c.name.toLowerCase()));
    const mcpCmds = listMcpPromptSlashCommands(session?.introspection.getMcpManager?.() ?? null, {
      takenNames: taken,
      onWarn: (msg) => warnings.push(msg),
    });
    for (const c of mcpCmds) {
      commands.push({
        name: c.name,
        description: c.description,
        argumentHint: c.argumentHint,
        source: "mcp",
        kind: "prompt",
      });
    }
  } catch (err) {
    warnings.push(`slash-command discovery failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { commands, warnings };
}

/** Discover markdown + MCP prompt slash commands for a cwd (shared by list/expand). */
async function discoverAllPromptCommands(ctx: ServerContext, cwd: string): Promise<{ commands: SlashCommand[]; warnings: string[] }> {
  const warnings: string[] = [];
  const reserved = new Set(sharedBuiltinCommands().map((c) => c.name));
  let extraDirs: string[] = [];
  try {
    const plugins = await discoverPlugins(cwd);
    extraDirs = pluginResourcePaths(plugins).commands;
  } catch {
    /* best-effort */
  }
  const session = liveSessionForCwd(ctx, cwd);
  const discovered = await discoverSlashCommands(cwd, {
    reservedNames: reserved,
    extraDirs,
    ...(session?.meta ? { trusted: (await session.meta.getProjectTrust()).trusted } : {}),
  });
  warnings.push(...discovered.warnings);
  const taken = new Set([...reserved, ...discovered.commands.map((c) => c.name.toLowerCase())]);
  const mcpCmds = listMcpPromptSlashCommands(session?.introspection.getMcpManager?.() ?? null, {
    takenNames: taken,
    onWarn: (msg) => warnings.push(msg),
  });
  return { commands: [...discovered.commands, ...mcpCmds], warnings };
}

/** Expand a prompt-kind slash command into user-turn text (markdown or MCP). */
export async function handleCommandsExpand(ctx: ServerContext, params: CommandsExpandParams): Promise<CommandsExpandResult> {
  assertInitialized(ctx);
  assertCwdInGrantScope(ctx, params?.cwd);
  const cwd = params?.cwd?.trim() ? resolve(params.cwd) : resolve(ctx.defaultCwd);
  const name = (params.name ?? "").trim().replace(/^\//, "");
  if (!name) {
    throw new RpcError(ErrorCode.InvalidParams, "commands/expand requires name");
  }
  const { commands } = await discoverAllPromptCommands(ctx, cwd);
  const cmd = findSlashCommand(commands, name);
  if (!cmd) {
    throw new RpcError(ErrorCode.InvalidParams, `unknown command: /${name}`);
  }
  const args = (params.args ?? "").trim();
  if (cmd.argumentHint && args.length === 0) {
    throw new RpcError(ErrorCode.InvalidParams, `Usage: /${cmd.name} ${cmd.argumentHint}`);
  }
  if (cmd.mcpPrompt) {
    const session = liveSessionForCwd(ctx, cwd);
    const mcp = session?.introspection.getMcpManager?.() ?? null;
    if (!mcp) {
      throw new RpcError(ErrorCode.InvalidRequest, "MCP not ready — cannot expand prompt command");
    }
    const prompt = await expandMcpPromptCommand(cmd, args, mcp);
    return {
      prompt,
      source: "mcp",
      model: cmd.model,
      allowedTools: cmd.allowedTools,
    };
  }
  return {
    prompt: renderCommandPrompt(cmd, args),
    source: cmd.source,
    model: cmd.model,
    allowedTools: cmd.allowedTools,
  };
}

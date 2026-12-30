/**
 * Runtime management & introspection for the `/mcp`, `/hooks`, `/agents`,
 * `/skills`, and `/context` slash commands: pre-formatted text + raw data for
 * hosts. Pure functions over session state; skills/agents rediscovered on demand.
 *
 * @module management
 */
import type { McpManager, McpToolDescriptor, McpResourceDescriptor, McpPromptDescriptor, McpStartError } from "@codepilot/mcp/mcp.js";
import type { HookEngine, HookEvent, HookEntry } from "@codepilot/hooks/hooks.js";
import { ALL_HOOK_EVENTS } from "@codepilot/hooks/hooks.js";
import { discoverSkills, type Skill } from "@codepilot/skills/skills.js";
import { discoverCustomAgents, type CustomAgent } from "@codepilot/skills/customAgents.js";

// ---------------------------------------------------------------------------
// MCP
// ---------------------------------------------------------------------------

export interface McpSummary {
  servers: Array<{
    name: string;
    connected: boolean;
    tools: number;
    resources: number;
    prompts: number;
  }>;
  errors: McpStartError[];
  tools: McpToolDescriptor[];
  resources: McpResourceDescriptor[];
  prompts: McpPromptDescriptor[];
}

/** Collect MCP server status, advertised tools/resources/prompts, and any
 * startup errors. Returns an empty summary when MCP is not configured. */
export function describeMcp(mcp: McpManager | null): McpSummary {
  if (!mcp) {
    return { servers: [], errors: [], tools: [], resources: [], prompts: [] };
  }
  const tools = mcp.listAllTools();
  const resources = mcp.listAllResources();
  const prompts = mcp.listAllPrompts();
  const errors = mcp.startErrors();
  // Derive per-server status. A server is "connected" if it has no entry in
  // startErrors; clients that started successfully may still advertise zero
  // tools, so we infer membership from the configs the manager knows about.
  const errored = new Set(errors.map((e) => e.server));
  const names = new Set<string>();
  for (const t of tools) names.add(t.server);
  for (const r of resources) names.add(r.server);
  for (const p of prompts) names.add(p.server);
  for (const e of errors) names.add(e.server);
  const servers = [...names].sort().map((name) => {
    const connected = !errored.has(name);
    return {
      name,
      connected,
      tools: tools.filter((t) => t.server === name).length,
      resources: resources.filter((r) => r.server === name).length,
      prompts: prompts.filter((p) => p.server === name).length,
    };
  });
  return { servers, errors, tools, resources, prompts };
}

/** Human-readable rendering of `describeMcp` for the TUI notice line. */
export function formatMcp(s: McpSummary): string {
  if (s.servers.length === 0 && s.errors.length === 0) {
    return "No MCP servers configured. Add servers to .codepilot/config.json or .mcp.json.";
  }
  const lines: string[] = ["MCP servers:"];
  for (const srv of s.servers) {
    const status = srv.connected ? "✓ connected" : "✗ failed";
    lines.push(`  ${srv.name}  [${status}]  ${srv.tools} tool(s), ${srv.resources} resource(s), ${srv.prompts} prompt(s)`);
  }
  if (s.errors.length > 0) {
    lines.push("");
    lines.push("Startup errors:");
    for (const e of s.errors) {
      lines.push(`  ${e.server}: ${e.message}`);
    }
  }
  if (s.tools.length > 0) {
    lines.push("");
    lines.push(`Tools (${s.tools.length}):`);
    for (const t of s.tools.slice(0, 50)) {
      const desc = t.description ? ` — ${(t.description.split("\n")[0] ?? "").slice(0, 60)}` : "";
      lines.push(`  ${t.server}__${t.name}${desc}`);
    }
    if (s.tools.length > 50) lines.push(`  … and ${s.tools.length - 50} more`);
  }
  if (s.prompts.length > 0) {
    lines.push("");
    lines.push(`Prompts (${s.prompts.length}) — slash /mcp__<server>__<name>:`);
    for (const p of s.prompts.slice(0, 50)) {
      const desc = p.description ? ` — ${p.description.split("\n")[0]!.slice(0, 60)}` : "";
      lines.push(`  mcp__${p.server}__${p.name}${desc}`);
    }
    if (s.prompts.length > 50) lines.push(`  … and ${s.prompts.length - 50} more`);
  }
  if (s.resources.length > 0) {
    lines.push("");
    lines.push(`Resources (${s.resources.length}) — @mcp:<server>/<uri>:`);
    for (const r of s.resources.slice(0, 50)) {
      const label = r.name && r.name !== r.uri ? `${r.name} (${r.uri})` : r.uri;
      lines.push(`  ${r.server}/${label}`);
    }
    if (s.resources.length > 50) lines.push(`  … and ${s.resources.length - 50} more`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

interface HooksSummary {
  events: Array<{ event: HookEvent; count: number; entries: HookEntry[] }>;
  total: number;
}

/** Collect all configured hooks across every event type. */
export function describeHooks(hooks: HookEngine): HooksSummary {
  const events = ALL_HOOK_EVENTS.map((event) => {
    const entries = hooks.listHooks(event);
    return { event, count: entries.length, entries };
  }).filter((e) => e.count > 0);
  const total = events.reduce((n, e) => n + e.count, 0);
  return { events, total };
}

/** Human-readable rendering of `describeHooks`. */
export function formatHooks(s: HooksSummary): string {
  if (s.total === 0) {
    return 'No hooks configured. Configure hooks in .codepilot/config.json under "hooks".';
  }
  const lines: string[] = [`Hooks (${s.total} total):`];
  for (const ev of s.events) {
    lines.push(`  ${ev.event} (${ev.count}):`);
    for (const h of ev.entries) {
      const target = h.command ? `cmd: ${h.command}` : h.http ? `http: ${h.http}` : "(no handler)";
      lines.push(`    [${h.matcher}] ${target}`);
    }
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Custom agents
// ---------------------------------------------------------------------------

interface AgentsSummary {
  agents: Array<{
    name: string;
    description: string;
    source: string;
    model?: string | undefined;
    tools?: string[] | undefined;
  }>;
  total: number;
}

/** Discover custom agents (`.codepilot/agents/*.md` + `~/.codepilot/agents/*.md`).
 * Async because it reads the filesystem. */
export async function describeAgents(cwd: string): Promise<AgentsSummary> {
  const map = await discoverCustomAgents(cwd);
  const agents = [...map.values()]
    .map((a: CustomAgent) => ({
      name: a.name,
      description: a.description,
      source: a.source,
      model: a.model,
      tools: a.tools,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { agents, total: agents.length };
}

/** Human-readable rendering of `describeAgents`. */
export function formatAgents(s: AgentsSummary): string {
  if (s.total === 0) {
    return "No custom agents. Create .codepilot/agents/<name>.md (frontmatter: name, description).";
  }
  const lines: string[] = [`Custom agents (${s.total}):`];
  for (const a of s.agents) {
    const model = a.model ? ` [model: ${a.model}]` : "";
    const tools = a.tools && a.tools.length > 0 ? ` [tools: ${a.tools.join(", ")}]` : "";
    lines.push(`  ${a.name} (${a.source})${model}${tools}`);
    lines.push(`    ${a.description}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

interface SkillsSummary {
  skills: Array<{
    name: string;
    description: string;
    source: string;
    when?: string | undefined;
  }>;
  total: number;
}

/** Discover skills from project, user, and built-in sources. */
export async function describeSkills(cwd: string): Promise<SkillsSummary> {
  const skills = await discoverSkills(cwd);
  const out = skills
    .map((s: Skill) => ({
      name: s.name,
      description: s.description,
      source: s.source,
      when: s.when,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { skills: out, total: out.length };
}

/** Human-readable rendering of `describeSkills`. */
export function formatSkills(s: SkillsSummary): string {
  if (s.total === 0) {
    return "No skills discovered. Add SKILL.md folders under .codepilot/skills/ or ~/.codepilot/skills/.";
  }
  const lines: string[] = [`Skills (${s.total}):`];
  for (const sk of s.skills) {
    const when = sk.when ? ` (when: ${sk.when})` : "";
    lines.push(`  ${sk.name} [${sk.source}]${when}`);
    lines.push(`    ${sk.description}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

export interface ContextSummary {
  /** Event-log-only token total (back-compat). */
  totalTokens: number;
  /** Full per-turn send estimate: event log + system prompt + skills + tool/MCP
   * schemas. The schemas + system prompt ride every request but live outside
   * the event log, so this exceeds `totalTokens` and is what the gauge uses. */
  sentTokens?: number;
  /** Provider-reported prompt size from the last request (0 until the first
   * response). The most accurate numerator when > 0. */
  providerInputTokens?: number;
  window: number;
  usagePercent: number;
  triggerThreshold: number;
  triggerFraction: number;
  autoCompactEnabled: boolean;
  byEventType: { type: string; tokens: number; count: number }[];
  /** Semantic breakdown: system prompt, skills, tool/MCP schemas,
   * conversation, current message, sub-agent work. Schemas + system prompt live
   * outside the event log but are sent every turn, so they are estimated
   * separately. */
  byCategory?: { category: string; tokens: number; isDeferred?: boolean }[];
  nativeCompaction?: { coversMessages: number; coveredTokens?: number; itemsTokens?: number } | undefined;
  topFileReads: { path: string; reads: number; tokens: number }[];
  duplicateReads: { path: string; reads: number }[];
}

/** Human labels for the semantic context categories. */
const CATEGORY_LABELS: Record<string, string> = {
  system: "system prompt",
  skills: "skills",
  tools: "tool definitions",
  mcp: "MCP tools",
  mcp_deferred: "MCP tools (deferred)",
  plugin_deferred: "plugin tools (deferred)",
  native_compaction: "native compaction",
  conversation: "conversation",
  lastMessage: "current message",
  subagent: "sub-agents",
};

/** Human-readable rendering of a `ContextSummary` (from `Session.contextReport`). */
export function formatContext(c: ContextSummary): string {
  const pct = c.usagePercent.toFixed(1);
  // Prefer the provider-reported prompt size, then the full send estimate, then
  // the event-log total — matching how `usagePercent` is computed in core.
  const shown = c.providerInputTokens && c.providerInputTokens > 0 ? c.providerInputTokens : c.sentTokens && c.sentTokens > 0 ? c.sentTokens : c.totalTokens;
  const lines: string[] = [
    `Context: ${shown.toLocaleString()} / ${c.window.toLocaleString()} tokens (${pct}%)`,
    `  auto-compact: ${c.autoCompactEnabled ? "on" : "off"} (trigger at ${c.triggerThreshold.toLocaleString()} = ${(c.triggerFraction * 100).toFixed(0)}%)`,
  ];
  if (c.nativeCompaction) {
    lines.push(`  native compaction: active (covers ${c.nativeCompaction.coversMessages} messages)`);
  }
  if (c.byCategory && c.byCategory.length > 0) {
    // Counted categories only — deferred MCP schemas are shown separately and do
    // not ride the per-turn request, so they are excluded from the send total.
    const counted = c.byCategory.filter((x) => !x.isDeferred);
    const deferred = c.byCategory.filter((x) => x.isDeferred);
    const catTotal = counted.reduce((n, x) => n + x.tokens, 0);
    lines.push(`  by category (≈${catTotal.toLocaleString()} tok sent per turn):`);
    for (const e of counted) {
      const share = catTotal > 0 ? ((e.tokens / catTotal) * 100).toFixed(1) : "0.0";
      const label = CATEGORY_LABELS[e.category] ?? e.category;
      lines.push(`    ${label}: ${e.tokens.toLocaleString()} tok (${share}%)`);
    }
    for (const e of deferred) {
      const label = CATEGORY_LABELS[e.category] ?? e.category;
      lines.push(`    ${label}: ${e.tokens.toLocaleString()} tok (on demand, not counted)`);
    }
  }
  if (c.byEventType.length > 0) {
    lines.push("  by event type:");
    for (const e of c.byEventType.slice(0, 8)) {
      lines.push(`    ${e.type}: ${e.tokens.toLocaleString()} tok (${e.count} event${e.count === 1 ? "" : "s"})`);
    }
  }
  if (c.duplicateReads.length > 0) {
    lines.push("  duplicate reads (consider /compact):");
    for (const d of c.duplicateReads.slice(0, 5)) {
      lines.push(`    ${d.path} (read ${d.reads}×)`);
    }
  }
  return lines.join("\n");
}

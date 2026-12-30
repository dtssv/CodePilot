// Human-readable renderings shared by clients for MCP and context summaries.
// Kept rendering-agnostic so every terminal/UI surface phrases these notices
// identically and cannot drift from the fields the server returns.

export interface McpSummaryLike {
  servers: Array<{
    name: string;
    connected: boolean;
    tools: number;
    resources: number;
    prompts: number;
  }>;
  errors: Array<{ server: string; message: string }>;
  tools: Array<{ server: string; name: string; description?: string | undefined }>;
  resources: Array<{ server: string; uri: string; name?: string | undefined }>;
  prompts: Array<{ server: string; name: string; description?: string | undefined }>;
}

export interface ContextSummaryLike {
  totalTokens: number;
  sentTokens?: number | undefined;
  providerInputTokens?: number | undefined;
  window: number;
  usagePercent: number;
  triggerThreshold: number;
  triggerFraction: number;
  autoCompactEnabled: boolean;
  byEventType: Array<{ type: string; tokens: number; count: number }>;
  byCategory?: Array<{ category: string; tokens: number; isDeferred?: boolean | undefined }> | undefined;
  nativeCompaction?: { coversMessages: number; coveredTokens?: number | undefined; itemsTokens?: number | undefined } | undefined;
  topFileReads: Array<{ path: string; reads: number; tokens?: number | undefined }>;
  duplicateReads: Array<{ path: string; reads: number; tokens?: number | undefined }>;
}

export function formatMcp(s: McpSummaryLike): string {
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
      const desc = p.description ? ` — ${(p.description.split("\n")[0] ?? "").slice(0, 60)}` : "";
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

const CONTEXT_CATEGORY_LABELS: Record<string, string> = {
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

export function formatContext(c: ContextSummaryLike): string {
  const pct = c.usagePercent.toFixed(1);
  const shown = c.providerInputTokens && c.providerInputTokens > 0 ? c.providerInputTokens : c.sentTokens && c.sentTokens > 0 ? c.sentTokens : c.totalTokens;
  const lines: string[] = [
    `Context: ${shown.toLocaleString()} / ${c.window.toLocaleString()} tokens (${pct}%)`,
    `  auto-compact: ${c.autoCompactEnabled ? "on" : "off"} (trigger at ${c.triggerThreshold.toLocaleString()} = ${(c.triggerFraction * 100).toFixed(0)}%)`,
  ];
  if (c.nativeCompaction) {
    lines.push(`  native compaction: active (covers ${c.nativeCompaction.coversMessages} messages)`);
  }
  if (c.byCategory && c.byCategory.length > 0) {
    const counted = c.byCategory.filter((x) => !x.isDeferred);
    const deferred = c.byCategory.filter((x) => x.isDeferred);
    const catTotal = counted.reduce((n, x) => n + x.tokens, 0);
    lines.push(`  by category (≈${catTotal.toLocaleString()} tok sent per turn):`);
    for (const e of counted) {
      const share = catTotal > 0 ? ((e.tokens / catTotal) * 100).toFixed(1) : "0.0";
      const label = CONTEXT_CATEGORY_LABELS[e.category] ?? e.category;
      lines.push(`    ${label}: ${e.tokens.toLocaleString()} tok (${share}%)`);
    }
    for (const e of deferred) {
      const label = CONTEXT_CATEGORY_LABELS[e.category] ?? e.category;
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

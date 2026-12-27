/**
 * Read-only inspection commands (show-*). Split from commandHandlers.ts.
 */

import { formatContext, formatMcp } from "@codepilot/ui-kit";
import { tuiConfigRpc } from "../../configRpc.js";
import { tuiEngineRpc } from "../../engineRpc.js";
import { t } from "../../i18n.js";
import type { CommandResult } from "../commands.js";
import type { SlashCommandHost, SlashCommandOutcome } from "./slashTypes.js";

interface RemoteMcpSurface {
  mcpRuntime(): Promise<{
    summary: import("@codepilot/core").McpSummary;
    disabled: string[];
    configured: string[];
    exposure: Record<string, string>;
    toolExposure: Record<string, Record<string, string>>;
  }>;
  mcpReconnect(name: string): Promise<void>;
  mcpToggleLive(name: string, enabled: boolean): Promise<void>;
  mcpExposureLive(name: string, exposure: string | undefined): Promise<void>;
  mcpToolExposureLive(name: string, tool: string, exposure: string | undefined): Promise<void>;
  mcpSignoutLive(name: string): Promise<{ removed: boolean }>;
}

type McpRuntimeSnapshot = Awaited<ReturnType<RemoteMcpSurface["mcpRuntime"]>>;

async function cycleMcpExposure(host: SlashCommandHost, remote: RemoteMcpSurface, name: string): Promise<void> {
  try {
    // Cycle codemode (default) → direct → hidden.
    // `deferred` is an alias of codemode here, so
    // the cycle never lands on it.
    const cycle = ["codemode", "direct", "hidden"] as const;
    const cur = (await remote.mcpRuntime()).exposure[name] ?? "codemode";
    const next = cycle[(cycle.indexOf(cur as never) + 1) % cycle.length];
    await remote.mcpExposureLive(name, next === "codemode" ? undefined : next);
    host.dispatch({ type: "set-notice", text: `${name}: exposure → ${next}` });
  } catch (err) {
    host.dispatch({
      type: "set-notice",
      text: `exposure failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  void openMcpPicker(host, remote);
}

async function toggleMcpServer(host: SlashCommandHost, remote: RemoteMcpSurface, name: string): Promise<void> {
  try {
    const nowDisabled = (await remote.mcpRuntime()).disabled.includes(name);
    const enabling = nowDisabled;
    await remote.mcpToggleLive(name, enabling);
    host.dispatch({
      type: "set-notice",
      text: `${name} ${enabling ? "enabled" : "disabled"} — persisted to config`,
    });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Toggle failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  void openMcpPicker(host, remote);
}

async function signInMcpServer(host: SlashCommandHost, remote: RemoteMcpSurface, name: string): Promise<void> {
  try {
    const rpc = tuiEngineRpc();
    let snap = await rpc.startMcpOauth(name);
    if (snap.url) {
      const { spawn: spawnChild } = await import("node:child_process");
      const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
      const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", snap.url] : [snap.url];
      spawnChild(opener, args, { detached: true, stdio: "ignore" }).unref();
      host.dispatch({
        type: "set-notice",
        text: `Authorize in browser: ${snap.url}`,
      });
    }
    const deadline = Date.now() + 120_000;
    while (snap.state === "pending" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      snap = await rpc.mcpOauthStatus(name);
      if (snap.url && snap.state === "pending") {
        host.dispatch({
          type: "set-notice",
          text: `Authorize in browser: ${snap.url}`,
        });
      }
    }
    host.dispatch({
      type: "set-notice",
      text:
        snap.state === "authorized"
          ? `${name} authorized`
          : `${name}: ${snap.error ?? (snap.state === "pending" ? "authorization timed out" : "authorization incomplete")}`,
    });
    if (snap.state === "authorized") await remote.mcpReconnect(name).catch(() => undefined);
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `OAuth failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  void openMcpPicker(host, remote);
}

async function signOutMcpServer(host: SlashCommandHost, remote: RemoteMcpSurface, name: string): Promise<void> {
  try {
    const removed = (await remote.mcpSignoutLive(name)).removed;
    host.dispatch({
      type: "set-notice",
      text: removed ? `Signed out of ${name} — stored credentials deleted` : `${name}: no stored credentials`,
    });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Sign-out failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  void openMcpPicker(host, remote);
}

async function reconnectMcpServer(host: SlashCommandHost, remote: RemoteMcpSurface, name: string): Promise<void> {
  await remote.mcpReconnect(name).catch((err: unknown) => {
    host.dispatch({
      type: "set-notice",
      text: `Reconnect failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  });
  // Errors collect inside the manager — read the
  // outcome back from a fresh snapshot.
  const after = await remote.mcpRuntime();
  const failed = after.summary.errors.find((e) => e.server === name);
  host.dispatch({
    type: "set-notice",
    text: failed
      ? `${name} still failing: ${failed.message.split("\n")[0]}`
      : `${name} reconnected — ${after.summary.servers.find((s) => s.name === name)?.tools ?? 0} tools`,
  });
  void openMcpPicker(host, remote);
}

async function cycleMcpToolExposure(
  host: SlashCommandHost,
  remote: RemoteMcpSurface,
  name: string,
  tool: string,
  current: string | undefined,
  serverLevel: string,
): Promise<void> {
  const cycle = [undefined, "direct", "codemode", "hidden"] as const;
  try {
    const cur = current as (typeof cycle)[number];
    const idx = cycle.indexOf(cur === undefined ? undefined : cur);
    const next = cycle[(idx + 1) % cycle.length];
    await remote.mcpToolExposureLive(name, tool, next);
    host.dispatch({
      type: "set-notice",
      text: `${name}/${tool}: ${next ?? `inherit (${serverLevel})`}`,
    });
  } catch (err) {
    host.dispatch({
      type: "set-notice",
      text: `tool exposure failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  void openMcpToolPicker(host, remote, name);
}

async function openMcpToolPicker(host: SlashCommandHost, remote: RemoteMcpSurface, name: string): Promise<void> {
  // Tool-level drill-in: every advertised tool with its
  // effective reachability. ^E cycles the per-tool
  // override — none (inherit the server default) through
  // direct / codemode / hidden and back — persisted to
  // the defining config file and reconciled live.
  const snap = await remote.mcpRuntime();
  const tools = snap.summary.tools.filter((t) => t.server === name);
  const serverLevel = snap.exposure[name] ?? "codemode";
  const overrides = snap.toolExposure[name] ?? {};
  if (tools.length === 0) {
    const err = snap.summary.errors.find((e) => e.server === name);
    host.dispatch({
      type: "set-notice",
      text: err ? `${name}: ${err.message.split("\n")[0]}` : `${name}: no tools advertised`,
    });
    return;
  }
  const options = await Promise.all(
    tools.map(async (t) => {
      const effective = await tuiEngineRpc().resolveMcpToolExposure(serverLevel as never, overrides as never, t.name);
      const isOverride = overrides[t.name] !== undefined;
      return {
        value: t.name,
        label: `${t.name}`,
        description: [effective, isOverride ? "override" : "inherited", t.description ? t.description.slice(0, 60) : ""].filter(Boolean).join(" · "),
      };
    }),
  );
  host.setSelectOverlay({
    title: `/mcp ${name}  (server default: ${serverLevel} · enter: details · ^E cycle tool override)`,
    emptyText: "(no tools advertised)",
    options,
    actions: [
      {
        input: "e",
        ctrl: true,
        hint: "^E cycle override",
        run: (tool) => {
          host.setSelectOverlay(null);
          const cur = overrides[tool];
          void cycleMcpToolExposure(host, remote, name, tool, cur, serverLevel);
        },
      },
    ],
    onPick: (tool) => {
      const toolInfo = tools.find((x) => x.name === tool);
      host.setSelectOverlay(null);
      host.dispatch({
        type: "set-notice",
        text: `${name}/${tool}:${toolInfo?.description ? `\n  ${toolInfo.description}` : t(" (no description)")}`,
      });
      void openMcpToolPicker(host, remote, name);
    },
  });
}

async function openMcpPicker(host: SlashCommandHost, remote: RemoteMcpSurface): Promise<void> {
  const snap = await remote.mcpRuntime();
  const current = snap.summary;
  const disabled = new Set(snap.disabled);
  // Servers needing attention sort first, then alphabetical;
  // disabled entries trail the list.
  const seen = new Set(current.servers.map((s) => s.name));
  const ordered = [...current.servers].sort((a, b) => {
    if (a.connected !== b.connected) return a.connected ? 1 : -1;
    return a.name.localeCompare(b.name);
  });
  for (const name of [...disabled].sort()) {
    if (!seen.has(name))
      ordered.push({
        name,
        connected: false,
        tools: 0,
        resources: 0,
        prompts: 0,
      });
  }
  host.setSelectOverlay({
    title: "/mcp  (enter: details · ^R reconnect · ^T on/off · ^E exposure · ^L sign in · ^O sign out)",
    emptyText: "(no MCP servers configured)",
    options: ordered.map((s) => {
      const err = current.errors.find((e) => e.server === s.name);
      const isDisabled = disabled.has(s.name);
      return {
        value: s.name,
        label: `${isDisabled ? "○" : s.connected ? "✓" : "✗"} ${s.name}${isDisabled ? " [disabled]" : ""}`,
        description: [
          `${s.tools} tools`,
          s.resources ? `${s.resources} resources` : "",
          s.prompts ? `${s.prompts} prompts` : "",
          snap.exposure[s.name] ? `exposure: ${snap.exposure[s.name]}` : "",
          err ? err.message.split("\n")[0]!.slice(0, 60) : "",
        ]
          .filter(Boolean)
          .join(" · "),
      };
    }),
    actions: [
      {
        input: "e",
        ctrl: true,
        hint: "^E exposure",
        run: (name) => {
          host.setSelectOverlay(null);
          void cycleMcpExposure(host, remote, name);
        },
      },
      {
        input: "t",
        ctrl: true,
        hint: "^T enable/disable",
        run: (name) => {
          host.setSelectOverlay(null);
          void toggleMcpServer(host, remote, name);
        },
      },
      {
        input: "l",
        ctrl: true,
        hint: "^L sign in (OAuth)",
        run: (name) => {
          host.setSelectOverlay(null);
          host.dispatch({
            type: "set-notice",
            text: `Starting OAuth for ${name}…`,
          });
          void signInMcpServer(host, remote, name);
        },
      },
      {
        input: "o",
        ctrl: true,
        hint: "^O sign out",
        run: (name) => {
          host.setSelectOverlay(null);
          void signOutMcpServer(host, remote, name);
        },
      },
      {
        input: "r",
        ctrl: true,
        hint: "^R reconnect",
        run: (name) => {
          host.setSelectOverlay(null);
          host.dispatch({ type: "set-notice", text: `Reconnecting ${name}…` });
          void reconnectMcpServer(host, remote, name);
        },
      },
    ],
    onPick: (name) => {
      host.setSelectOverlay(null);
      void openMcpToolPicker(host, remote, name);
    },
  });
}

export async function handleShowMcp(_result: Extract<CommandResult, { kind: "show-mcp" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  try {
    // Unified data surface: local sessions read the in-process
    // manager; remote sessions round-trip to the server hosting
    // the live session (its manager is server-side).
    const candidate = host.session as unknown as RemoteMcpSurface;
    const remote: RemoteMcpSurface | null = typeof candidate.mcpRuntime === "function" ? candidate : null;
    if (!remote) {
      host.dispatch({
        type: "set-notice",
        text: formatMcp({
          servers: [],
          errors: [],
          tools: [],
          resources: [],
          prompts: [],
        }),
      });
      return { kind: "done" };
    }
    const first: McpRuntimeSnapshot = await remote.mcpRuntime();
    if (first.summary.servers.length === 0 && first.summary.errors.length === 0 && first.configured.length === 0) {
      host.dispatch({ type: "set-notice", text: formatMcp(first.summary) });
      return { kind: "done" };
    }
    void openMcpPicker(host, remote);
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Failed to query MCP: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { kind: "done" };
}

export async function handleShowHooks(_result: Extract<CommandResult, { kind: "show-hooks" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  try {
    const text = await tuiEngineRpc().describeHooks(host.session.id);
    host.dispatch({ type: "set-notice", text });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Failed to query hooks: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { kind: "done" };
}

export async function handleShowAgents(_result: Extract<CommandResult, { kind: "show-agents" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  try {
    const text = await tuiEngineRpc().describeAgents(host.session.getCwd(), host.session.id);
    host.dispatch({ type: "set-notice", text });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Failed to query agents: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { kind: "done" };
}

export async function handleShowSkills(_result: Extract<CommandResult, { kind: "show-skills" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  try {
    const text = await tuiEngineRpc().describeSkills(host.session.getCwd(), host.session.id);
    host.dispatch({ type: "set-notice", text });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Failed to query skills: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { kind: "done" };
}

export async function handleShowInvocations(
  result: Extract<CommandResult, { kind: "show-invocations" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  try {
    const entries = await host.session.introspection.getToolInvocationLedger();
    host.setInvocationViewer({
      entries,
      ...(result.args ? { args: result.args } : {}),
    });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Failed to query invocations: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { kind: "done" };
}

export async function handleShowTasks(_result: Extract<CommandResult, { kind: "show-tasks" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  try {
    const jobs = await host.session.subagents.listBackgroundSubagents();
    host.setTaskViewer({ jobs });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Failed to query background tasks: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { kind: "done" };
}

export async function handleShowContext(result: Extract<CommandResult, { kind: "show-context" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  try {
    const report = await host.session.compaction.contextReport();
    let text = formatContext(report);
    if (result.precise) {
      const precise = await host.session.compaction.preciseContextCount();
      text += precise
        ? `\n  precise (provider count): ${precise.inputTokens.toLocaleString()} tokens`
        : `\n  precise count unavailable (set context.preciseCount: "on-demand" and use a provider that supports it)`;
    }
    host.dispatch({ type: "set-notice", text });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Failed to query context: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { kind: "done" };
}

export async function handleShowCost(_result: Extract<CommandResult, { kind: "show-cost" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  const usageHost = host.session as typeof host.session & {
    fetchUsage?: () => Promise<ReturnType<typeof host.session.introspection.getUsage>>;
  };
  const u = usageHost.fetchUsage ? await usageHost.fetchUsage() : usageHost.introspection.getUsage();
  const formatCost = (value: number | undefined) => (value === undefined ? "unpriced" : `$${value.toFixed(4)}`);
  const cost = u.costUSD === undefined ? "unknown (model not in the cost catalog)" : `$${u.costUSD.toFixed(4)}${u.unpricedEvents > 0 ? " + unpriced" : ""}`;
  const usageLine = (v: { input: number; output: number; cacheRead: number; cacheWrite: number }) =>
    `input ${v.input.toLocaleString()} · output ${v.output.toLocaleString()} · ` +
    `cache read ${v.cacheRead.toLocaleString()} · cache write ${v.cacheWrite.toLocaleString()}`;
  const lines = [`Session cost: ${cost}`, `  ${usageLine(u)}`];
  // Session-level spend caps (config maxCostUSD/maxTotalTokens): progress
  // against the contracted budget, same shape as the tree-budget row below.
  const cfg = (
    host.session as {
      config?: { maxCostUSD?: number; maxTotalTokens?: number };
    }
  ).config;
  if (cfg?.maxCostUSD && u.costUSD !== undefined) {
    const state = u.costUSD >= cfg.maxCostUSD ? "exhausted" : "remaining";
    lines.push(
      `  cost budget: $${u.costUSD.toFixed(4)} of $${cfg.maxCostUSD.toFixed(2)} spent` + ` (${state} $${Math.max(0, cfg.maxCostUSD - u.costUSD).toFixed(4)})`,
    );
  }
  if (cfg?.maxTotalTokens) {
    const total = u.input + u.output;
    const state = total >= cfg.maxTotalTokens ? "exhausted" : "remaining";
    lines.push(`  token budget: ${total.toLocaleString()} of ${cfg.maxTotalTokens.toLocaleString()} tokens (${state})`);
  }
  if (u.treeBudget) {
    const state = u.treeBudget.exceeded ? "exhausted" : "remaining";
    lines.push(
      `  tree budget: $${u.treeBudget.usd.toFixed(4)} of $${u.treeBudget.budgetUsd.toFixed(2)} spent` +
        ` (${state} $${Math.max(0, u.treeBudget.budgetUsd - u.treeBudget.usd).toFixed(4)})`,
    );
  }
  if (u.subagents.input > 0 || u.subagents.output > 0) {
    lines.push(`  direct: ${formatCost(u.direct.costUSD)} · ${usageLine(u.direct)}`);
    lines.push(`  sub-agents: ${formatCost(u.subagents.costUSD)} · ${usageLine(u.subagents)}`);
    for (const row of u.subagentRows.slice(0, 8)) {
      const label = (row.teamMember ? `${row.teamMember}${row.teamRole ? ` (${row.teamRole})` : ""}` : row.agentType) ?? row.subagentSessionId ?? "sub-agent";
      const model = row.model ? ` · ${row.model}` : "";
      lines.push(`    ${label}${model}: ${formatCost(row.usage.costUSD)} · ${usageLine(row.usage)}`);
    }
    if (u.subagentRows.length > 8) lines.push(`    … ${u.subagentRows.length - 8} more sub-agent row(s)`);
  }
  host.dispatch({
    type: "set-notice",
    text: lines.join("\n"),
  });
  return { kind: "done" };
}

export async function handleShowUsage(_result: Extract<CommandResult, { kind: "show-usage" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  const u = host.session.introspection.getUsage();
  const billed = u.input + u.cacheRead + u.cacheWrite;
  const hitRate = billed > 0 ? (u.cacheRead / billed) * 100 : 0;
  const waste = await host.session.introspection.getCacheWaste();
  const wasteText =
    waste.wastedTokens > 0 ? `${waste.wastedTokens.toLocaleString()} tokens${waste.wastedCostUSD > 0 ? ` ($${waste.wastedCostUSD.toFixed(4)})` : ""}` : "none";
  // Per-cause attribution: the cause is what makes the number
  // actionable — idle expiry suggests keeping the session warm,
  // model switch is expected when the user swaps models, and an
  // unknown cause means prompt-prefix drift worth investigating.
  const causeLabels: Record<string, string> = {
    idle_expiry: "idle expiry (cache TTL elapsed between turns)",
    model_switch: "model switch (different model = different cache)",
    tools: "tool schema changed in the sent prefix",
    system: "system prompt changed in the sent prefix",
    history: "conversation history rewritten in the sent prefix",
    unknown: "unattributed (prompt-prefix drift)",
  };
  const byCause = new Map<string, { tokens: number; cost: number; count: number }>();
  for (const miss of waste.misses) {
    if (miss.cause === "cold_start") continue;
    const cur = byCause.get(miss.cause) ?? { tokens: 0, cost: 0, count: 0 };
    cur.tokens += miss.missedTokens;
    cur.cost += miss.missedCostUSD ?? 0;
    cur.count++;
    byCause.set(miss.cause, cur);
  }
  const causeLines = [...byCause.entries()]
    .sort((a, b) => b[1].tokens - a[1].tokens)
    .map(([cause, agg]) => {
      const cost = agg.cost > 0 ? ` ($${agg.cost.toFixed(4)})` : "";
      return `    ${causeLabels[cause] ?? cause}: ${agg.tokens.toLocaleString()} tokens${cost} across ${agg.count} turn(s)`;
    });
  const worstBreak = waste.misses.filter((m) => m.breakRegion !== undefined && m.breakOffset !== undefined).sort((a, b) => b.missedTokens - a.missedTokens)[0];
  const breakLine = worstBreak
    ? `\n  worst prefix break: turn ${worstBreak.turnIndex + 1} — ${worstBreak.breakRegion} first differed at byte ${worstBreak.breakOffset}`
    : "";
  host.dispatch({
    type: "set-notice",
    text:
      `${t("Session token usage:")}\n` +
      `  input ${u.input.toLocaleString()}\n` +
      `  output ${u.output.toLocaleString()}\n` +
      `  cache read ${u.cacheRead.toLocaleString()}\n` +
      `  cache write ${u.cacheWrite.toLocaleString()}\n` +
      `  cache hit ${hitRate.toFixed(1)}%\n` +
      `  attributed re-bill ${wasteText}` +
      (causeLines.length > 0 ? `\n${causeLines.join("\n")}` : "") +
      breakLine +
      (waste.expectedRebills > 0 ? `\n  expected re-bills (compaction/branch boundaries): ${waste.expectedRebills}` : ""),
  });
  return { kind: "done" };
}

export async function handleShowArtifacts(_result: Extract<CommandResult, { kind: "show-artifacts" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  const report = await host.session.introspection.getBudgetReport();
  if (report.offloadCount === 0) {
    host.dispatch({
      type: "set-notice",
      text: "Output budget: no spills — every tool result fit inline.",
    });
    return { kind: "done" };
  }
  const fmtBytes = (n: number) => (n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : `${(n / 1024).toFixed(1)} KB`);
  const lines: string[] = [`Output budget: ${report.offloadCount} spill(s), ${fmtBytes(report.totalBytes)} moved to artifacts`];
  for (const share of report.byTool.slice(0, 5)) {
    lines.push(`  ${share.tool}: ${share.count}x, ${fmtBytes(share.bytes)}`);
  }
  const tgt = report.byTarget;
  const parts: string[] = [];
  if (tgt.tool_result.count > 0) parts.push(`tool results ${fmtBytes(tgt.tool_result.bytes)}`);
  if (tgt.tool_call_input.count > 0) parts.push(`tool inputs ${fmtBytes(tgt.tool_call_input.bytes)}`);
  if (tgt.image.count > 0) parts.push(`images ${fmtBytes(tgt.image.bytes)}`);
  if (parts.length > 0) lines.push(`  by kind: ${parts.join(" · ")}`);
  const biggest = report.largest[0];
  if (biggest) {
    lines.push(`  largest: ${fmtBytes(biggest.bytes)}${biggest.tool ? ` from ${biggest.tool}` : ""} — read_artifact ${biggest.artifactRef}`);
  }
  host.dispatch({ type: "set-notice", text: lines.join("\n") });
  return { kind: "done" };
}

export async function handleShowTree(_result: Extract<CommandResult, { kind: "show-tree" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  await host.openTreePicker();
  return { kind: "done" };
}

function formatPluginConfigValue(v: string | number | boolean | undefined): string {
  return v === undefined ? "(unset)" : JSON.stringify(v);
}

export async function handleShowPlugins(result: Extract<CommandResult, { kind: "show-plugins" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  try {
    const plugins = await tuiEngineRpc().listPlugins();
    if (plugins.length === 0) {
      host.dispatch({
        type: "set-notice",
        text: "No plugins installed. Install with: codepilot plugin install <git-url>. Plugins live in ~/.codepilot/plugins/.",
      });
      return { kind: "done" };
    }

    if (result.configOp) {
      const op = result.configOp;
      const plugin = plugins.find((pl) => pl.name === op.plugin);
      if (!plugin) {
        host.dispatch({
          type: "set-notice",
          text: `Unknown plugin: ${op.plugin}`,
        });
        return { kind: "done" };
      }
      const field = plugin.userConfig?.[op.key];
      if (!field) {
        host.dispatch({
          type: "set-notice",
          text: `Plugin "${op.plugin}" declares no userConfig key "${op.key}".`,
        });
        return { kind: "done" };
      }
      let value: string | number | boolean | null = null;
      if (op.action === "set") {
        const rawText = op.value ?? "";
        if (field.type === "boolean") {
          if (rawText !== "true" && rawText !== "false") {
            host.dispatch({
              type: "set-notice",
              text: `"${op.key}" is boolean — value must be true or false.`,
            });
            return { kind: "done" };
          }
          value = rawText === "true";
        } else if (field.type === "number") {
          const num = Number(rawText);
          if (rawText.trim() === "" || Number.isNaN(num)) {
            host.dispatch({
              type: "set-notice",
              text: `"${op.key}" is number — value must be numeric.`,
            });
            return { kind: "done" };
          }
          value = num;
        } else {
          value = rawText;
        }
      }
      await tuiConfigRpc().setPluginUserConfig(op.plugin, op.key, value);
      host.dispatch({
        type: "set-notice",
        text:
          op.action === "reset"
            ? `${op.plugin}.${op.key} reset to default — takes effect when the session reloads plugins.`
            : `${op.plugin}.${op.key} = ${formatPluginConfigValue(value ?? undefined)} — takes effect when the session reloads plugins.`,
      });
      return { kind: "done" };
    }

    const lines: string[] = [`Plugins (${plugins.length}):`];
    for (const p of plugins) {
      lines.push(`  ${p.name} v${p.version} [${p.source}]`);
      lines.push(`    ${p.description}`);
      const schema = p.userConfig;
      if (schema && Object.keys(schema).length > 0) {
        const resolved = p.userConfigValues ?? {};
        lines.push("    userConfig:");
        for (const key of Object.keys(schema).sort()) {
          const f = schema[key]!;
          const label = f.title ?? key;
          const defaultNote = f.default !== undefined ? `, default ${formatPluginConfigValue(f.default)}` : "";
          lines.push(`      ${key} (${f.type}${defaultNote}) — ${label}: ${formatPluginConfigValue(resolved[key])}`);
        }
        lines.push(`    edit: /plugins set ${p.name} <key> <value> · reset: /plugins reset ${p.name} <key>`);
      }
    }
    host.dispatch({ type: "set-notice", text: lines.join("\n") });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Failed to query plugins: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { kind: "done" };
}

export async function handleShowPlan(_result: Extract<CommandResult, { kind: "show-plan" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  const plan = host.state.plan;
  host.dispatch({
    type: "set-notice",
    text: plan === undefined ? t("(no plan yet)") : plan.map((s, i) => `${i + 1}. [${s.status}] ${s.title}`).join("\n"),
  });
  return { kind: "done" };
}

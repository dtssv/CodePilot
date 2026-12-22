/**
 * Read-only inspection commands (show-*). Split from commandHandlers.ts.
 */

import type { CommandResult } from "../commands.js";
import type { SlashCommandHost, SlashCommandOutcome } from "./slashTypes.js";
import { applyPluginUserConfigWrite, describeAgents, describeHooks, describeMcp, describeSkills, disabledServerNames, discoverPlugins, formatAgents, formatContext, formatHooks, formatMcp, formatSkills, readUserConfigFile, resolvePluginUserConfig, setMcpServerEnabledInConfig, setMcpServerExposureInConfig, setMcpToolExposureInConfig, validatePluginUserConfigValue, writeUserConfigFile } from "@codepilot/core";

export async function handleShowMcp(
  result: Extract<CommandResult, { kind: "show-mcp" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  try {
    // Unified data surface: local sessions read the in-process
    // manager; remote sessions round-trip to the server hosting
    // the live session (its manager is server-side).
    interface RemoteMcpSurface {
      mcpRuntime(): Promise<{ summary: import("@codepilot/core").McpSummary; disabled: string[]; configured: string[]; exposure: Record<string, string>; toolExposure: Record<string, Record<string, string>> }>;
      mcpReconnect(name: string): Promise<void>;
      mcpToggleLive(name: string, enabled: boolean): Promise<void>;
      mcpExposureLive(name: string, exposure: string | undefined): Promise<void>;
      mcpToolExposureLive(name: string, tool: string, exposure: string | undefined): Promise<void>;
      mcpSignoutLive(name: string): Promise<{ removed: boolean }>;
    }
    const remote: RemoteMcpSurface | null =
      host.controller.kind === "remote" ? (host.session as unknown as RemoteMcpSurface) : null;
    const manager = remote ? null : host.session.introspection.getMcpManager();
    if (!remote && !manager) {
      host.dispatch({ type: "set-notice", text: formatMcp(describeMcp(null)) });
      return { kind: "done" };
    }
    const snapshot = async (): Promise<{
      summary: import("@codepilot/core").McpSummary;
      disabled: string[];
      configured: string[];
      exposure: Record<string, string>;
      toolExposure: Record<string, Record<string, string>>;
    }> => {
      if (remote) return await remote.mcpRuntime();
      const configured =
        (host.session.meta.getConfig() as { mcpServers?: Record<string, Record<string, Record<string, unknown>>> }).mcpServers ?? {};
      const exposure: Record<string, string> = {};
      for (const name of Object.keys(configured)) {
        const live = manager!.getServerConfig(name)?.exposure ?? configured[name]?.exposure;
        if (typeof live === "string") exposure[name] = live;
      }
      const toolExposure: Record<string, Record<string, string>> = {};
      for (const name of Object.keys(configured)) {
        const live = manager!.getServerConfig(name)?.toolExposure ?? configured[name]?.toolExposure;
        if (live && typeof live === "object") {
          toolExposure[name] = { ...(live as Record<string, string>) };
        }
      }
      return {
        summary: describeMcp(manager),
        disabled: [...disabledServerNames(configured)],
        configured: Object.keys(configured),
        exposure,
        toolExposure,
      };
    };
    const first = await snapshot();
    if (first.summary.servers.length === 0 && first.summary.errors.length === 0 && first.configured.length === 0) {
      host.dispatch({ type: "set-notice", text: formatMcp(first.summary) });
      return { kind: "done" };
    }
    const openMcpPicker = (): void => {
      void (async () => {
        const snap = await snapshot();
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
          if (!seen.has(name)) ordered.push({ name, connected: false, tools: 0, resources: 0, prompts: 0 });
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
                void (async () => {
                  try {
                    // Cycle codemode (default) → direct → hidden.
                    // `deferred` is an alias of codemode here, so
                    // the cycle never lands on it.
                    const cycle = ["codemode", "direct", "hidden"] as const;
                    const cur = (await snapshot()).exposure[name] ?? "codemode";
                    const next = cycle[(cycle.indexOf(cur as never) + 1) % cycle.length];
                    if (remote) {
                      await remote.mcpExposureLive(name, next === "codemode" ? undefined : next);
                    } else {
                      const cwd = host.session.getCwd();
                      await setMcpServerExposureInConfig(cwd, name, next === "codemode" ? undefined : next);
                      const merged =
                        (host.session.meta.getConfig() as { mcpServers?: Record<string, Record<string, unknown>> })
                          .mcpServers ?? {};
                      const entry = { ...(merged[name] ?? {}) };
                      if (next === "codemode") delete entry.exposure;
                      else entry.exposure = next;
                      await manager!.setServerConfig(name, entry as never);
                    }
                    host.dispatch({ type: "set-notice", text: `${name}: exposure → ${next}` });
                  } catch (err) {
                    host.dispatch({ type: "set-notice", text: `exposure failed: ${err instanceof Error ? err.message : String(err)}` });
                  }
                  openMcpPicker();
                })();
              },
            },
            {
              input: "t",
              ctrl: true,
              hint: "^T enable/disable",
              run: (name) => {
                host.setSelectOverlay(null);
                void (async () => {
                  try {
                    const nowDisabled = (await snapshot()).disabled.includes(name);
                    const enabling = nowDisabled;
                    if (remote) {
                      await remote.mcpToggleLive(name, enabling);
                    } else {
                      const cwd = host.session.getCwd();
                      await setMcpServerEnabledInConfig(cwd, name, enabling);
                      const merged =
                        (host.session.meta.getConfig() as { mcpServers?: Record<string, Record<string, unknown>> })
                          .mcpServers ?? {};
                      if (enabling) {
                        const entry = { ...merged[name] } as Record<string, unknown>;
                        delete entry.disabled;
                        await manager!.setServerConfig(name, entry as never);
                      } else {
                        await manager!.setServerConfig(name, null);
                      }
                    }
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
                  openMcpPicker();
                })();
              },
            },
            {
              input: "l",
              ctrl: true,
              hint: "^L sign in (OAuth)",
              run: (name) => {
                host.setSelectOverlay(null);
                if (remote) {
                  host.dispatch({
                    type: "set-notice",
                    text: "OAuth sign-in for remote sessions: use the desktop/web connector settings",
                  });
                  openMcpPicker();
                  return;
                }
                host.dispatch({ type: "set-notice", text: `Starting OAuth for ${name}…` });
                void (async () => {
                  try {
                    const { authorizeMcpServer } = await import("@codepilot/core");
                    const { spawn: spawnChild } = await import("node:child_process");
                    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
                    const r = await authorizeMcpServer(name, {
                      cwd: host.session.getCwd(),
                      openAuthUrl: (_server, url) => {
                        const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
                        spawnChild(opener, args, { detached: true, stdio: "ignore" }).unref();
                        host.dispatch({ type: "set-notice", text: `Authorize in browser: ${url}` });
                      },
                    });
                    host.dispatch({
                      type: "set-notice",
                      text: r.authorized ? `${name} authorized` : `${name}: ${r.error ?? "authorization incomplete"}`,
                    });
                    if (r.authorized) await manager!.reconnectServer(name).catch(() => undefined);
                  } catch (err: unknown) {
                    host.dispatch({
                      type: "set-notice",
                      text: `OAuth failed: ${err instanceof Error ? err.message : String(err)}`,
                    });
                  }
                  openMcpPicker();
                })();
              },
            },
            {
              input: "o",
              ctrl: true,
              hint: "^O sign out",
              run: (name) => {
                host.setSelectOverlay(null);
                void (async () => {
                  try {
                    let removed: boolean;
                    if (remote) {
                      removed = (await remote.mcpSignoutLive(name)).removed;
                    } else {
                      const { signOutMcpServer } = await import("@codepilot/core");
                      removed = (await signOutMcpServer(name, { cwd: host.session.getCwd() })).removed;
                      await manager!.reconnectServer(name).catch(() => undefined);
                    }
                    host.dispatch({
                      type: "set-notice",
                      text: removed
                        ? `Signed out of ${name} — stored credentials deleted`
                        : `${name}: no stored credentials`,
                    });
                  } catch (err: unknown) {
                    host.dispatch({
                      type: "set-notice",
                      text: `Sign-out failed: ${err instanceof Error ? err.message : String(err)}`,
                    });
                  }
                  openMcpPicker();
                })();
              },
            },
            {
              input: "r",
              ctrl: true,
              hint: "^R reconnect",
              run: (name) => {
                host.setSelectOverlay(null);
                host.dispatch({ type: "set-notice", text: `Reconnecting ${name}…` });
                void (async () => {
                  if (remote) {
                    await remote.mcpReconnect(name).catch((err: unknown) => {
                      host.dispatch({
                        type: "set-notice",
                        text: `Reconnect failed: ${err instanceof Error ? err.message : String(err)}`,
                      });
                    });
                  } else {
                    await manager!.reconnectServer(name).catch((err: unknown) => {
                      host.dispatch({
                        type: "set-notice",
                        text: `Reconnect failed: ${err instanceof Error ? err.message : String(err)}`,
                      });
                    });
                  }
                  // Errors collect inside the manager — read the
                  // outcome back from a fresh snapshot.
                  const after = await snapshot();
                  const failed = after.summary.errors.find((e) => e.server === name);
                  host.dispatch({
                    type: "set-notice",
                    text: failed
                      ? `${name} still failing: ${failed.message.split("\n")[0]}`
                      : `${name} reconnected — ${after.summary.servers.find((s) => s.name === name)?.tools ?? 0} tools`,
                  });
                  openMcpPicker();
                })();
              },
            },
          ],
          onPick: (name) => {
            host.setSelectOverlay(null);
            // Tool-level drill-in: every advertised tool with its
            // effective reachability. ^E cycles the per-tool
            // override — none (inherit the server default) through
            // direct / codemode / hidden and back — persisted to
            // the defining config file and reconciled live.
            const openToolPicker = (): void => {
              void (async () => {
                const snap = await snapshot();
                const tools = snap.summary.tools.filter((t) => t.server === name);
                const serverLevel = snap.exposure[name] ?? "codemode";
                const overrides = snap.toolExposure[name] ?? {};
                const { resolveMcpToolExposure } = await import("@codepilot/core");
                if (tools.length === 0) {
                  const err = snap.summary.errors.find((e) => e.server === name);
                  host.dispatch({
                    type: "set-notice",
                    text: err ? `${name}: ${err.message.split("\n")[0]}` : `${name}: no tools advertised`,
                  });
                  return;
                }
                const cycle = [undefined, "direct", "codemode", "hidden"] as const;
                host.setSelectOverlay({
                  title: `/mcp ${name}  (server default: ${serverLevel} · enter: details · ^E cycle tool override)`,
                  emptyText: "(no tools advertised)",
                  options: tools.map((t) => {
                    const effective = resolveMcpToolExposure(serverLevel as never, overrides as never, t.name);
                    const isOverride = overrides[t.name] !== undefined;
                    return {
                      value: t.name,
                      label: `${t.name}`,
                      description: [
                        effective,
                        isOverride ? "override" : "inherited",
                        t.description ? t.description.slice(0, 60) : "",
                      ]
                        .filter(Boolean)
                        .join(" · "),
                    };
                  }),
                  actions: [
                    {
                      input: "e",
                      ctrl: true,
                      hint: "^E cycle override",
                      run: (tool) => {
                        host.setSelectOverlay(null);
                        void (async () => {
                          try {
                            const cur = overrides[tool] as (typeof cycle)[number];
                            const idx = cycle.indexOf(cur === undefined ? undefined : cur);
                            const next = cycle[(idx + 1) % cycle.length];
                            if (remote) {
                              await remote.mcpToolExposureLive(name, tool, next);
                            } else {
                              const cwd = host.session.getCwd();
                              await setMcpToolExposureInConfig(cwd, name, tool, next);
                              const merged =
                                (host.session.meta.getConfig() as { mcpServers?: Record<string, Record<string, unknown>> })
                                  .mcpServers ?? {};
                              const entry = { ...(merged[name] ?? {}) };
                              const map = { ...((entry.toolExposure as Record<string, unknown> | undefined) ?? {}) };
                              if (next === undefined) delete map[tool];
                              else map[tool] = next;
                              if (Object.keys(map).length === 0) delete entry.toolExposure;
                              else entry.toolExposure = map;
                              await manager!.setServerConfig(name, entry as never);
                            }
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
                          openToolPicker();
                        })();
                      },
                    },
                  ],
                  onPick: (tool) => {
                    const t = tools.find((x) => x.name === tool);
                    host.setSelectOverlay(null);
                    host.dispatch({
                      type: "set-notice",
                      text: `${name}/${tool}:${t?.description ? `\n  ${t.description}` : " (no description)"}`,
                    });
                    openToolPicker();
                  },
                });
              })();
            };
            openToolPicker();
          },
        });
      })();
    };
    openMcpPicker();
  } catch (err: unknown) {
    host.dispatch({ type: "set-notice", text: `Failed to query MCP: ${err instanceof Error ? err.message : String(err)}` });
  }
  return { kind: "done" };
}

export async function handleShowHooks(
  result: Extract<CommandResult, { kind: "show-hooks" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  try {
    const summary = describeHooks(host.session.introspection.getHookEngine());
    host.dispatch({ type: "set-notice", text: formatHooks(summary) });
  } catch (err: unknown) {
    host.dispatch({ type: "set-notice", text: `Failed to query hooks: ${err instanceof Error ? err.message : String(err)}` });
  }
  return { kind: "done" };
}

export async function handleShowAgents(
  result: Extract<CommandResult, { kind: "show-agents" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  try {
    const summary = await describeAgents(host.session.getCwd());
    host.dispatch({ type: "set-notice", text: formatAgents(summary) });
  } catch (err: unknown) {
    host.dispatch({ type: "set-notice", text: `Failed to query agents: ${err instanceof Error ? err.message : String(err)}` });
  }
  return { kind: "done" };
}

export async function handleShowSkills(
  result: Extract<CommandResult, { kind: "show-skills" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  try {
    const summary = await describeSkills(host.session.getCwd());
    host.dispatch({ type: "set-notice", text: formatSkills(summary) });
  } catch (err: unknown) {
    host.dispatch({ type: "set-notice", text: `Failed to query skills: ${err instanceof Error ? err.message : String(err)}` });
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
    host.dispatch({ type: "set-notice", text: `Failed to query invocations: ${err instanceof Error ? err.message : String(err)}` });
  }
  return { kind: "done" };
}

export async function handleShowTasks(
  result: Extract<CommandResult, { kind: "show-tasks" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  try {
    const jobs = await host.session.subagents.listBackgroundSubagents();
    host.setTaskViewer({ jobs });
  } catch (err: unknown) {
    host.dispatch({ type: "set-notice", text: `Failed to query background tasks: ${err instanceof Error ? err.message : String(err)}` });
  }
  return { kind: "done" };
}

export async function handleShowContext(
  result: Extract<CommandResult, { kind: "show-context" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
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
    host.dispatch({ type: "set-notice", text: `Failed to query context: ${err instanceof Error ? err.message : String(err)}` });
  }
  return { kind: "done" };
}

export async function handleShowCost(
  result: Extract<CommandResult, { kind: "show-cost" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  const usageHost = host.session as typeof host.session & {
    fetchUsage?: () => Promise<ReturnType<typeof host.session.introspection.getUsage>>;
  };
  const u = usageHost.fetchUsage ? await usageHost.fetchUsage() : usageHost.introspection.getUsage();
  const formatCost = (value: number | undefined) =>
    value === undefined ? "unpriced" : `$${value.toFixed(4)}`;
  const cost =
    u.costUSD === undefined
      ? "unknown (model not in the cost catalog)"
      : `$${u.costUSD.toFixed(4)}${u.unpricedEvents > 0 ? " + unpriced" : ""}`;
  const usageLine = (v: { input: number; output: number; cacheRead: number; cacheWrite: number }) =>
    `input ${v.input.toLocaleString()} · output ${v.output.toLocaleString()} · ` +
    `cache read ${v.cacheRead.toLocaleString()} · cache write ${v.cacheWrite.toLocaleString()}`;
  const lines = [
    `Session cost: ${cost}`,
    `  ${usageLine(u)}`,
  ];
  // Session-level spend caps (config maxCostUSD/maxTotalTokens): progress
  // against the contracted budget, same shape as the tree-budget row below.
  const cfg = (host.session as { config?: { maxCostUSD?: number; maxTotalTokens?: number } }).config;
  if (cfg?.maxCostUSD && u.costUSD !== undefined) {
    const state = u.costUSD >= cfg.maxCostUSD ? "exhausted" : "remaining";
    lines.push(
      `  cost budget: $${u.costUSD.toFixed(4)} of $${cfg.maxCostUSD.toFixed(2)} spent` +
      ` (${state} $${Math.max(0, cfg.maxCostUSD - u.costUSD).toFixed(4)})`,
    );
  }
  if (cfg?.maxTotalTokens) {
    const total = u.input + u.output;
    const state = total >= cfg.maxTotalTokens ? "exhausted" : "remaining";
    lines.push(
      `  token budget: ${total.toLocaleString()} of ${cfg.maxTotalTokens.toLocaleString()} tokens (${state})`,
    );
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
      const label =
        (row.teamMember ? `${row.teamMember}${row.teamRole ? ` (${row.teamRole})` : ""}` : row.agentType) ??
        row.subagentSessionId ??
        "sub-agent";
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

export async function handleShowUsage(
  result: Extract<CommandResult, { kind: "show-usage" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  const u = host.session.introspection.getUsage();
  const billed = u.input + u.cacheRead + u.cacheWrite;
  const hitRate = billed > 0 ? (u.cacheRead / billed) * 100 : 0;
  const waste = await host.session.introspection.getCacheWaste();
  const wasteText =
    waste.wastedTokens > 0
      ? `${waste.wastedTokens.toLocaleString()} tokens` +
        (waste.wastedCostUSD > 0 ? ` ($${waste.wastedCostUSD.toFixed(4)})` : "")
      : "none";
  // Per-cause attribution: the cause is what makes the number
  // actionable — idle expiry suggests keeping the session warm,
  // model switch is expected when the user swaps models, and an
  // unknown cause means prompt-prefix drift worth investigating.
  const causeLabels: Record<string, string> = {
    idle_expiry: "idle expiry (cache TTL elapsed between turns)",
    model_switch: "model switch (different model = different cache)",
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
  // Surface the worst unattributed break in detail: which prompt-shape
  // field drifted, and which tool schema changed when known.
  const worstUnknown = waste.misses
    .filter((m) => m.cause === "unknown" && (m.breakFields?.length || m.toolBreaks?.length))
    .sort((a, b) => b.missedTokens - a.missedTokens)[0];
  const breakLine = worstUnknown
    ? `\n  worst prefix break: turn ${worstUnknown.turnIndex + 1} — ` +
      [
        ...(worstUnknown.breakFields?.length ? [`fields: ${worstUnknown.breakFields.join(", ")}`] : []),
        ...(worstUnknown.toolBreaks?.length ? [`tools: ${worstUnknown.toolBreaks.join(", ")}`] : []),
      ].join("; ")
    : "";
  host.dispatch({
    type: "set-notice",
    text:
      `Session token usage:\n` +
      `  input ${u.input.toLocaleString()}\n` +
      `  output ${u.output.toLocaleString()}\n` +
      `  cache read ${u.cacheRead.toLocaleString()}\n` +
      `  cache write ${u.cacheWrite.toLocaleString()}\n` +
      `  cache hit ${hitRate.toFixed(1)}%\n` +
      `  attributed re-bill ${wasteText}` +
      (causeLines.length > 0 ? `\n${causeLines.join("\n")}` : "") +
      breakLine +
      (waste.expectedRebills > 0
        ? `\n  expected re-bills (compaction/branch boundaries): ${waste.expectedRebills}`
        : ""),
  });
  return { kind: "done" };
}

export async function handleShowArtifacts(
  result: Extract<CommandResult, { kind: "show-artifacts" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  const report = await host.session.introspection.getBudgetReport();
  if (report.offloadCount === 0) {
    host.dispatch({
      type: "set-notice",
      text: "Output budget: no spills — every tool result fit inline.",
    });
    return { kind: "done" };
  }
  const fmtBytes = (n: number) =>
    n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : `${(n / 1024).toFixed(1)} KB`;
  const lines: string[] = [
    `Output budget: ${report.offloadCount} spill(s), ${fmtBytes(report.totalBytes)} moved to artifacts`,
  ];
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
    lines.push(
      `  largest: ${fmtBytes(biggest.bytes)}${biggest.tool ? ` from ${biggest.tool}` : ""} — read_artifact ${biggest.artifactRef}`,
    );
  }
  host.dispatch({ type: "set-notice", text: lines.join("\n") });
  return { kind: "done" };
}

export async function handleShowTree(
  result: Extract<CommandResult, { kind: "show-tree" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  await host.openTreePicker();
  return { kind: "done" };
}

function formatPluginConfigValue(v: string | number | boolean | undefined): string {
  return v === undefined ? "(unset)" : JSON.stringify(v);
}

export async function handleShowPlugins(
  result: Extract<CommandResult, { kind: "show-plugins" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  try {
    const plugins = await discoverPlugins(host.session.getCwd());
    if (plugins.size === 0) {
      host.dispatch({ type: "set-notice", text: "No plugins installed. Install with: codepilot plugin install <git-url>. Plugins live in ~/.codepilot/plugins/." });
      return { kind: "done" };
    }

    if (result.configOp) {
      const op = result.configOp;
      const plugin = [...plugins.values()].find((pl) => pl.manifest.name === op.plugin);
      if (!plugin) {
        host.dispatch({ type: "set-notice", text: `Unknown plugin: ${op.plugin}` });
        return { kind: "done" };
      }
      const field = plugin.manifest.userConfig?.[op.key];
      if (!field) {
        host.dispatch({ type: "set-notice", text: `Plugin "${op.plugin}" declares no userConfig key "${op.key}".` });
        return { kind: "done" };
      }
      let value: string | number | boolean | null = null;
      if (op.action === "set") {
        const rawText = op.value ?? "";
        if (field.type === "boolean") {
          if (rawText !== "true" && rawText !== "false") {
            host.dispatch({ type: "set-notice", text: `"${op.key}" is boolean — value must be true or false.` });
            return { kind: "done" };
          }
          value = rawText === "true";
        } else if (field.type === "number") {
          const num = Number(rawText);
          if (rawText.trim() === "" || Number.isNaN(num)) {
            host.dispatch({ type: "set-notice", text: `"${op.key}" is number — value must be numeric.` });
            return { kind: "done" };
          }
          value = num;
        } else {
          value = rawText;
        }
        const invalid = validatePluginUserConfigValue(field, op.key, value);
        if (invalid) {
          host.dispatch({ type: "set-notice", text: invalid });
          return { kind: "done" };
        }
      }
      const { raw } = await readUserConfigFile();
      applyPluginUserConfigWrite(raw as Record<string, unknown>, op.plugin, op.key, value);
      await writeUserConfigFile(raw);
      host.dispatch({
        type: "set-notice",
        text: op.action === "reset"
          ? `${op.plugin}.${op.key} reset to default — takes effect when the session reloads plugins.`
          : `${op.plugin}.${op.key} = ${formatPluginConfigValue(value ?? undefined)} — takes effect when the session reloads plugins.`,
      });
      return { kind: "done" };
    }

    const { raw } = await readUserConfigFile().catch(() => ({ raw: {} as Record<string, unknown> }));
    const stored = (raw as { pluginConfig?: Record<string, Record<string, string | number | boolean>> }).pluginConfig ?? {};
    const lines: string[] = [`Plugins (${plugins.size}):`];
    for (const p of plugins.values()) {
      lines.push(`  ${p.manifest.name} v${p.manifest.version} [${p.source}]`);
      lines.push(`    ${p.manifest.description}`);
      const schema = p.manifest.userConfig;
      if (schema && Object.keys(schema).length > 0) {
        const resolved = resolvePluginUserConfig(p.manifest, stored[p.manifest.name]);
        lines.push("    userConfig:");
        for (const key of Object.keys(schema).sort()) {
          const f = schema[key];
          const label = f.title ?? key;
          const defaultNote = f.default !== undefined ? `, default ${formatPluginConfigValue(f.default)}` : "";
          lines.push(`      ${key} (${f.type}${defaultNote}) — ${label}: ${formatPluginConfigValue(resolved[key])}`);
        }
        lines.push(`    edit: /plugins set ${p.manifest.name} <key> <value> · reset: /plugins reset ${p.manifest.name} <key>`);
      }
    }
    host.dispatch({ type: "set-notice", text: lines.join("\n") });
  } catch (err: unknown) {
    host.dispatch({ type: "set-notice", text: `Failed to query plugins: ${err instanceof Error ? err.message : String(err)}` });
  }
  return { kind: "done" };
}

export async function handleShowPlan(
  result: Extract<CommandResult, { kind: "show-plan" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  const plan = host.state.plan;
  host.dispatch({
    type: "set-notice",
    text:
      plan === undefined
        ? "(no plan yet)"
        : plan.map((s, i) => `${i + 1}. [${s.status}] ${s.title}`).join("\n"),
  });
  return { kind: "done" };
}

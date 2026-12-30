// Shared helpers for the context-window usage gauge (footer gauge + sidebar
// breakdown). Keeping the numerator/percent/colour logic in one place ensures
// the compact gauge and the detailed breakdown always agree.

import type { ContextReport } from "../protocol/client";
import type { AppState } from "./reducer.js";

interface ContextReportClient {
  sessionContextReport(sessionId: string): Promise<ContextReport>;
}

const contextReportCache = new WeakMap<object, Map<string, { key: string; promise: Promise<ContextReport> }>>();

/**
 * Share one `session/compaction/report` request between the footer gauge and
 * the task-panel breakdown for the same session + refresh key. Without this
 * both mounted surfaces issue an identical full-history scan on every update.
 */
export function loadSessionContextReport(client: ContextReportClient, sessionId: string, refreshKey: string): Promise<ContextReport> {
  let bySession = contextReportCache.get(client);
  if (!bySession) {
    bySession = new Map();
    contextReportCache.set(client, bySession);
  }
  const existing = bySession.get(sessionId);
  if (existing && existing.key === refreshKey) return existing.promise;
  const promise = client.sessionContextReport(sessionId).catch((err: unknown) => {
    if (bySession.get(sessionId)?.promise === promise) bySession.delete(sessionId);
    throw err;
  });
  bySession.set(sessionId, { key: refreshKey, promise });
  return promise;
}

/**
 * Numerator the gauge displays: provider-reported prompt size if available
 * (ground truth), else the per-turn send estimate, else the event-log total.
 * Mirrors core's `usagePercent` in `Session.contextReport`.
 */
export function effectiveContextTokens(r: ContextReport): number {
  if (r.providerInputTokens && r.providerInputTokens > 0) return r.providerInputTokens;
  if (r.sentTokens && r.sentTokens > 0) return r.sentTokens;
  return r.totalTokens;
}

/** Fraction (0–1) of the window in use, based on the effective numerator. */
export function contextFraction(r: ContextReport): number {
  if (!r.window || r.window <= 0) return 0;
  return Math.min(1, effectiveContextTokens(r) / r.window);
}

export type ContextSeverity = "ok" | "warn" | "critical";

/**
 * Colour band for the gauge. Goes `warn` as usage approaches the compaction
 * trigger and `critical` at/after it, so the user sees pressure building before
 * an auto-compaction kicks in.
 */
export function contextSeverity(r: ContextReport): ContextSeverity {
  const used = effectiveContextTokens(r);
  const trigger = r.triggerThreshold > 0 ? r.triggerThreshold : r.window * 0.92;
  if (used >= trigger) return "critical";
  // Warn once within ~85% of the trigger point.
  if (used >= trigger * 0.85) return "warn";
  return "ok";
}

/** CSS variable for the gauge fill colour, by severity. */
export function severityColor(sev: ContextSeverity): string {
  switch (sev) {
    case "critical":
      return "var(--color-remove)";
    case "warn":
      return "var(--color-warn, #d98300)";
    default:
      return "var(--color-ink-dim)";
  }
}

/** Distinct, theme-aware hues for the context breakdown categories. */
const CATEGORY_COLORS: Record<string, string> = {
  system: "var(--color-context-system)",
  skills: "var(--color-context-skills)",
  tools: "var(--color-context-tools)",
  mcp: "var(--color-context-mcp)",
  mcp_deferred: "var(--color-context-deferred)",
  plugin_deferred: "var(--color-context-deferred)",
  native_compaction: "var(--color-context-mcp)",
  conversation: "var(--color-context-conversation)",
  lastMessage: "var(--color-context-last-message)",
  subagent: "var(--color-context-subagent)",
};

export function contextCategoryColor(category: string): string {
  return CATEGORY_COLORS[category] ?? "var(--color-ink-faint)";
}

/**
 * Trigger key for context-report fetches. It changes when the transcript
 * grows, a tool result or run settles, usage/context figures move, or the
 * model/endpoint/mode (which determine the context window) changes. It stays
 * stable during token-by-token streaming deltas so the gauge does not hammer
 * the protocol with a request per delta.
 */
export function contextRefreshKey(
  state: Pick<AppState, "rows" | "status" | "usage" | "model" | "providerId" | "agentMode"> & {
    rowsRevision?: number | undefined;
    backgroundCompaction?: AppState["backgroundCompaction"];
  },
): string {
  const rows = state.rows;
  const count = rows.length;
  const last = rows[count - 1];
  let tail = "empty";
  if (last?.kind === "message") {
    tail = `m:${last.msg.id}:${last.msg.streaming ? 1 : 0}`;
  } else if (last?.kind === "tool") {
    tail = `t:${last.tool.id}:${last.tool.status}:${last.tool.result?.length ?? 0}`;
  } else if (last) {
    tail = `${last.kind}:${(last as { at?: number }).at ?? ""}`;
  }
  const u = state.usage;
  const bg = state.backgroundCompaction;
  return [
    count,
    state.rowsRevision ?? 0,
    tail,
    bg ? `${bg.inFlight ? 1 : 0}:${bg.state ?? ""}:${bg.at}` : "",
    state.status,
    u.input,
    u.output,
    u.cacheRead ?? 0,
    u.cacheWrite ?? 0,
    state.model ?? "",
    state.providerId ?? "",
    state.agentMode,
  ].join("|");
}

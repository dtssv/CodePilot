// Usage and per-request accounting for one provider stream attempt.
// Kept separate from stream event consumption so token semantics are testable
// as an explicit execution-state boundary.

import type { UsageInfo } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { ProviderFailureKind } from "@codepilot/contracts/chatProvider.js";

interface RunUsageState {
  totalUsage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    costUSD?: number | undefined;
  };
  lastInputTokens: number;
}

export interface RequestUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheBreakpoints: number;
  costUSD?: number | undefined;
}

export function emptyRequestUsage(): RequestUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheBreakpoints: 0,
  };
}

/** Apply one provider usage snapshot. Providers may emit the same cumulative
 * snapshot more than once; only the increase is credited to the run. Returns
 * the snapshot when it carried new information, undefined for a duplicate. */
export function applyUsageSnapshot(
  state: RunUsageState,
  requestUsage: RequestUsage,
  usage: UsageInfo,
  onUsage?: (delta: { input: number; output: number; cacheRead: number; cacheWrite: number; costUSD?: number | undefined }) => void,
): RequestUsage | undefined {
  const snap: RequestUsage = {
    input: usage.input ?? 0,
    output: usage.output ?? 0,
    cacheRead: usage.cacheRead ?? 0,
    cacheWrite: usage.cacheWrite ?? 0,
    cacheBreakpoints: usage.cacheBreakpoints ?? 0,
    ...(usage.costUSD !== undefined ? { costUSD: usage.costUSD } : {}),
  };
  const dIn = Math.max(0, snap.input - (requestUsage.input || 0));
  const dOut = Math.max(0, snap.output - (requestUsage.output || 0));
  const dCr = Math.max(0, snap.cacheRead - (requestUsage.cacheRead || 0));
  const dCw = Math.max(0, snap.cacheWrite - (requestUsage.cacheWrite || 0));
  const dCb = Math.max(0, snap.cacheBreakpoints - (requestUsage.cacheBreakpoints || 0));
  const dCost = snap.costUSD !== undefined ? Math.max(0, snap.costUSD - (requestUsage.costUSD ?? 0)) : 0;
  if (dIn === 0 && dOut === 0 && dCr === 0 && dCw === 0 && dCb === 0 && dCost === 0) return undefined;

  requestUsage.input = snap.input;
  requestUsage.output = snap.output;
  requestUsage.cacheRead = snap.cacheRead;
  requestUsage.cacheWrite = snap.cacheWrite;
  requestUsage.cacheBreakpoints = snap.cacheBreakpoints;
  if (snap.costUSD !== undefined) requestUsage.costUSD = snap.costUSD;
  state.totalUsage.input = (state.totalUsage.input || 0) + dIn;
  state.totalUsage.output = (state.totalUsage.output || 0) + dOut;
  state.totalUsage.cacheRead = (state.totalUsage.cacheRead || 0) + dCr;
  state.totalUsage.cacheWrite = (state.totalUsage.cacheWrite || 0) + dCw;
  if (dCost > 0) state.totalUsage.costUSD = (state.totalUsage.costUSD ?? 0) + dCost;
  // Request size is the WHOLE prompt, not the full-price lane: `input`
  // excludes cache traffic by the UsageInfo invariant, so in a warm-cache
  // session it collapses to the new-token delta while the cached bulk still
  // occupies the window. The contract reserves `promptTokens` for exactly
  // this measurement; the lane sum is the equivalent fallback (normalized
  // lanes never overlap).
  const promptTotal = usage.promptTokens ?? snap.input + snap.cacheRead + snap.cacheWrite;
  if (promptTotal > 0) state.lastInputTokens = promptTotal;
  onUsage?.({
    input: dIn,
    output: dOut,
    cacheRead: dCr,
    cacheWrite: dCw,
    ...(dCost > 0 ? { costUSD: dCost } : {}),
  });
  return snap;
}

/** Durable per-request timing/usage row. This is diagnostics evidence, not
 * model transcript content; `systemNoticeIds` are acknowledged only when the
 * request row is actually persisted. */
export function buildRequestEvent(args: {
  startedAt: number;
  finishedAt: number;
  ttftMs?: number | undefined;
  model: string;
  provider?: string | undefined;
  usage: RequestUsage;
  ok: boolean;
  systemNoticeIds?: readonly string[] | undefined;
  error?: string | null | undefined;
  failureKind?: ProviderFailureKind | undefined;
  inputFingerprint?: string | undefined;
  traceId?: string | undefined;
  spanId?: string | undefined;
}): Extract<Event, { type: "request" }> {
  return {
    type: "request",
    startedAt: args.startedAt,
    finishedAt: args.finishedAt,
    durationMs: args.finishedAt - args.startedAt,
    ...(args.ttftMs !== undefined ? { ttftMs: args.ttftMs } : {}),
    model: args.model,
    ...(args.provider ? { provider: args.provider } : {}),
    inputTokens: args.usage.input || undefined,
    outputTokens: args.usage.output || undefined,
    cacheReadTokens: args.usage.cacheRead || undefined,
    cacheWriteTokens: args.usage.cacheWrite || undefined,
    cacheBreakpoints: args.usage.cacheBreakpoints || undefined,
    ok: args.ok,
    ...(args.systemNoticeIds && args.systemNoticeIds.length > 0 ? { systemNoticeIds: [...args.systemNoticeIds] } : {}),
    ...(args.error && args.failureKind ? { failureKind: args.failureKind } : {}),
    ...(args.inputFingerprint ? { inputFingerprint: args.inputFingerprint } : {}),
    ...(args.traceId ? { traceId: args.traceId } : {}),
    ...(args.spanId ? { spanId: args.spanId } : {}),
  };
}

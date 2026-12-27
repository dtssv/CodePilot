// Detached subagent execution: the serializable spawn contract. A spec file
// carries everything the child process needs to reconstruct the runner —
// data crosses the process boundary, live parent channels do not. Secrets
// never enter the spec: the child re-runs loadConfig(cwd) in its own process.
// @module subagent/detachedSpec

import { z } from "zod";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import { PERMISSION_MODES } from "@codepilot/contracts/modes.js";
import { PROVIDER_NAMES } from "@codepilot/contracts/provider.js";

const RetryMilliseconds = z.number().int().positive();

/** Non-secret endpoint posture frozen at spawn. Credentials and arbitrary
 * headers deliberately stay out of the spec; the child reuses the machine's
 * config/environment for those while keeping the endpoint/model selection stable. */
const DetachedEndpointSnapshotSchema = z
  .object({
    provider: z.enum(PROVIDER_NAMES).optional(),
    model: z.string().optional(),
    smallModel: z.string().optional(),
    baseURL: z.string().optional(),
    azureApiVersion: z.string().optional(),
    apiStyle: z.enum(["chat", "responses"]).optional(),
    bedrockApi: z.enum(["openai", "messages"]).optional(),
    maxRetries: z.number().int().nonnegative().optional(),
    baseRetryDelayMs: RetryMilliseconds.optional(),
    maxRetryDelayMs: RetryMilliseconds.optional(),
    retryAbortOnDelayMs: RetryMilliseconds.optional(),
    streamIdleTimeoutMs: z.number().int().nonnegative().optional(),
    // Custom request headers of the active preset (private gateways / routing
    // headers) — without them the child hits the same endpoint shaped
    // differently and upstreams reject misrouted requests.
    headers: z.record(z.string()).optional(),
    // Active provider preset name at spawn: the child re-flattens it through
    // useProvider() after reloading config so apiKey/headers/apiStyle resolve
    // exactly as the parent had them (keys never enter the spec itself).
    providerPreset: z.string().optional(),
    // Runtime apiKey of the parent endpoint, cpenc-encrypted at spec-write
    // time (never plaintext at rest). Required because the runtime endpoint
    // may diverge from every preset — re-flattening a preset can pair the
    // wrong key with the frozen baseURL.
    apiKey: z.string().optional(),
    promptCache: z
      .object({ ttl: z.enum(["5m", "1h"]).optional() })
      .strict()
      .optional(),
    fallbacks: z
      .array(
        z
          .object({
            provider: z.enum(PROVIDER_NAMES),
            baseURL: z.string().optional(),
            model: z.string().optional(),
          })
          .strict(),
      )
      .optional(),
    fallbackPolicy: z
      .object({ onQuota: z.enum(["next", "fail"]).optional() })
      .strict()
      .optional(),
    virtualModels: z
      .record(
        z
          .object({
            name: z.string().optional(),
            description: z.string().optional(),
            levels: z.record(z.string()),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

export type DetachedEndpointSnapshot = z.infer<typeof DetachedEndpointSnapshotSchema>;

export function snapshotDetachedEndpoint(config: CodepilotConfig, providerPreset?: string): DetachedEndpointSnapshot {
  const out: DetachedEndpointSnapshot = {};
  for (const key of [
    "provider",
    "model",
    "smallModel",
    "baseURL",
    "azureApiVersion",
    "apiStyle",
    "bedrockApi",
    "maxRetries",
    "baseRetryDelayMs",
    "maxRetryDelayMs",
    "retryAbortOnDelayMs",
    "streamIdleTimeoutMs",
    "promptCache",
    "fallbackPolicy",
    "virtualModels",
  ] as const) {
    const value = config[key];
    if (value !== undefined) Object.assign(out, { [key]: value });
  }
  if (config.apiKey) out.apiKey = config.apiKey;
  if (config.headers) out.headers = { ...config.headers };
  if (providerPreset) out.providerPreset = providerPreset;
  if (config.fallbacks) {
    out.fallbacks = config.fallbacks.map((fallback) => ({
      provider: fallback.provider,
      ...(fallback.baseURL !== undefined ? { baseURL: fallback.baseURL } : {}),
      ...(fallback.model !== undefined ? { model: fallback.model } : {}),
    }));
  }
  return out;
}

/** Permission posture at spawn time. Detached execution freezes this
 * snapshot: the child cannot ask the parent's user, so anything requiring a
 * prompt is denied — background execution is non-interactive by contract. */
const DetachedPermissionSnapshotSchema = z
  .object({
    mode: z.enum(PERMISSION_MODES),
    rules: z.array(z.string()).default([]),
    ruleBuckets: z
      .object({
        allow: z.array(z.string()).default([]),
        ask: z.array(z.string()).default([]),
        deny: z.array(z.string()).default([]),
      })
      .strict()
      .optional(),
  })
  .strict();

/** Team roster for a detached team execution. The whole orchestration runs
 * inside ONE child process: members are the child's internal fan-out, never
 * individually adoptable — the team is the atomic unit of control because
 * member-independent detach would orphan the merge step if the orchestration
 * died. Plain data; member objectives may be absent when a leader writes
 * assignments. */
const DetachedTeamSchema = z
  .object({
    members: z
      .array(
        z
          .object({
            role: z.enum(["leader", "worker", "specialist"]),
            objective: z.string().optional(),
            name: z.string().optional(),
            agent_type: z.string().optional(),
            tools: z.array(z.string()).optional(),
            model: z.string().optional(),
            maxSteps: z.number().int().positive().optional(),
          })
          .strict(),
      )
      .min(1),
    merge_strategy: z.enum(["leader_summary", "voting", "concat"]).optional(),
    shared_worktree: z.boolean().optional(),
    isolation: z.enum(["per-member", "shared", "none"]).optional(),
    team_board: z.boolean().optional(),
  })
  .strict();

/** Serializable subset of the runner input + factory reconstruction data.
 * What is NOT here is as important as what is: no endpoint following (the
 * parent's endpoint is frozen into `model`/`config` rebuild), no ask-user
 * channel, no dynamic sandbox expansion. */
export const DetachedSubagentSpecSchema = z
  .object({
    /** Spec format version — adoption after daemon upgrade must reject
     * unknown shapes rather than misinterpret them. */
    version: z.literal(1),
    cwd: z.string().min(1),
    objective: z.string().min(1),
    agentType: z.string().optional(),
    model: z.string().optional(),
    maxSteps: z.number().int().positive().optional(),
    depth: z.number().int().nonnegative().default(1),
    isolation: z.enum(["none", "worktree"]).default("none"),
    context: z.enum(["fresh", "fork"]).default("fresh"),
    /** Materialized fork seed — a snapshot by nature, serialized as events. */
    forkEvents: z.array(z.unknown()).optional(),
    // Frozen copy of the parent's static system prefix at spawn — the child
    // process cannot share the parent's live getter, but the cache it warms
    // is provider-side, so a concurrent detached fan-out still rides it.
    parentStaticPrefix: z.string().optional(),
    forkMaxTokens: z.number().int().positive().optional(),
    omitMemory: z.boolean().default(false),
    outputSchema: z.record(z.unknown()).optional(),
    /** Non-secret provider endpoint frozen at spawn. */
    endpoint: DetachedEndpointSnapshotSchema.optional(),
    /** Spawn-time permission posture. */
    permissions: DetachedPermissionSnapshotSchema,
    /** Resolved sandbox policy snapshot (as produced by resolveSandbox). */
    sandbox: z.record(z.unknown()),
    deliveryRoots: z.array(z.string()).default([]),
    scratchDir: z.string().optional(),
    projectStateDir: z.string().optional(),
    artifactStoreDir: z.string().optional(),
    /** Session id the child writes its transcript under — stable across
     * adoption so a continue after daemon restart reattaches. */
    sessionId: z.string().min(1),
    /** Dispatch sequence of this run. Adoption after a restart must reuse the
     * same value so the durable completion notice id stays `bg_${runSeq}_${sessionId}`. */
    runSeq: z.number().int().nonnegative().optional(),
    /** Parent session for completion delivery after restart. */
    parentSessionId: z.string().min(1),
    ownerId: z.string().min(1),
    timeoutMs: z.number().int().positive().optional(),
    maxCostUSD: z.number().positive().optional(),
    /** When present the child runs the team orchestration instead of a
     * single-agent run; the single-agent fields above then describe the
     * team-level envelope (objective, permissions, sandbox). */
    team: DetachedTeamSchema.optional(),
    /** Resume a prior sub-agent transcript instead of starting fresh. The
     * transcript is file-state on the shared machine — the child reads it
     * exactly as an in-process runner would. */
    continueSessionId: z.string().min(1).optional(),
    continueText: z.string().optional(),
    /** W3C traceparent of the spawning tool call. Optional for specs written
     * before trace propagation; invalid values are ignored by the child. */
    traceparent: z
      .string()
      .regex(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/)
      .optional(),
    /** Append-only JSONL the parent steers into; the child consumes by
     * atomic rename so no line is ever lost to a read/write race. */
    mailboxPath: z.string().optional(),
  })
  .strict();

export type DetachedSubagentSpec = z.infer<typeof DetachedSubagentSpecSchema>;

/** Terminal result written by the child on completion (any outcome). The
 * result file appearing is itself the completion signal — its absence with a
 * dead pid is how adoption detects a crash. */
export const DetachedSubagentResultSchema = z
  .object({
    sessionId: z.string(),
    outcome: z.enum(["completed", "failed", "cancelled", "timeout", "budget"]),
    conclusion: z.string(),
    usage: z
      .object({
        inputTokens: z.number().default(0),
        outputTokens: z.number().default(0),
        costUSD: z.number().optional(),
      })
      .optional(),
    error: z.string().optional(),
    finishedAt: z.number(),
  })
  .strict();

export type DetachedSubagentResult = z.infer<typeof DetachedSubagentResultSchema>;

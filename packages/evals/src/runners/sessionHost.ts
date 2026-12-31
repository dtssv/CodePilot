import { createSession, defaultAgentFactory, type CodepilotConfig, type Event, type StepPolicy } from "@codepilot/core";
import type { EvalTask } from "../plan.js";
import type { HostRunner, RunnerPartialResult } from "./types.js";
import { estimateCostUsd, type EvalUsage, type ModelPricing, type TranscriptEvent } from "../types.js";

type EvalSession = Awaited<ReturnType<typeof createSession>>;

/**
 * A run whose last request failed at the provider says nothing about the
 * agent. An oversized prompt does: keeping it within the limits is the agent's
 * job.
 */
function providerFailure(events: readonly Event[]): string | null {
  const last = events.flatMap((e) => (e.type === "request" ? [e] : [])).at(-1);
  if (!last || last.ok) return null;
  if (last.failureKind === "context_overflow" || last.failureKind === "payload_too_large") return null;
  const error = events.flatMap((e) => (e.type === "error" ? [e] : [])).at(-1);
  return error?.message ?? `provider request failed (${last.failureKind ?? "unknown"})`;
}

/** Plays a task's prompts, in order, through one in-process session. */
export class SessionHostRunner implements HostRunner {
  constructor(
    readonly kind: string,
    private readonly open: (workspaceDir: string, task: EvalTask) => Promise<EvalSession>,
    private readonly pricing?: ModelPricing,
  ) {}

  async run(task: EvalTask, workspaceDir: string): Promise<RunnerPartialResult> {
    const session = await this.open(workspaceDir, task);
    try {
      const started = Date.now();
      for (const prompt of task.prompts) {
        // Browser control is activated by the explicit `/browser` command, not
        // merely by browser.enabled in config; invoke the task the same way a
        // user would so the model tool surface includes browser_*.
        const opts = task.category === "browser" ? { displayAs: `/browser ${prompt}` } : undefined;
        await session.turns.prompt(prompt, undefined, undefined, opts);
      }
      const durationMs = Date.now() - started;
      const events = session.history.getEvents();
      const failure = providerFailure(events);
      if (failure) throw new Error(failure);
      return {
        transcript: mapSessionEvents(events),
        usage: { ...usageFromEvents(events, this.pricing), durationMs },
      };
    } finally {
      await session.lifecycle.dispose();
    }
  }
}

export interface LiveSessionRunnerOptions {
  /** Provider name (defaults to `LLM_PROVIDER` env or `"anthropic"`). */
  provider?: string;
  /** Model id (defaults to `LLM_MODEL` env). */
  model?: string;
  /** API key (defaults to `LLM_API_KEY` env). */
  apiKey?: string;
  /** Optional base URL (defaults to `LLM_BASE_URL` env). */
  baseURL?: string;
  /** Additional config merged into each eval session (variants override here). */
  config?: CodepilotConfig;
  /** Price table for cost estimates when the provider reports no `costUSD`. */
  pricing?: ModelPricing;
  /** Exact step-policy set for ablation arms; undefined keeps the default kernel set. */
  policies?: readonly StepPolicy[];
}

type UsageSnapshot = Extract<Event, { type: "usage" }>["usage"];

/**
 * Token / request / cost totals for one run. A `usage` event is an absolute
 * snapshot of the CURRENT request (runAgent re-emits it as it grows), so only
 * the last snapshot before each `request` event counts; `rollup` events are
 * sub-agent sums and add directly. Summing every usage event double-counts.
 */
export function usageFromEvents(events: readonly Event[], pricing?: ModelPricing): EvalUsage {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let requests = 0;
  let reportedCost = 0;
  let sawCost = false;
  let current: UsageSnapshot | null = null;
  const add = (u: UsageSnapshot): void => {
    inputTokens += u.input;
    outputTokens += u.output;
    cacheReadTokens += u.cacheRead ?? 0;
    cacheWriteTokens += u.cacheWrite ?? 0;
    if (typeof u.costUSD === "number") {
      reportedCost += u.costUSD;
      sawCost = true;
    }
  };
  for (const e of events) {
    if (e.type === "usage") {
      if (e.rollup) add(e.usage);
      else current = e.usage;
    } else if (e.type === "request") {
      requests += 1;
      if (current) add(current);
      current = null;
    }
  }
  if (current) add(current);
  const usage: EvalUsage = {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: inputTokens + outputTokens,
    requests,
  };
  if (sawCost) usage.costUsd = reportedCost;
  else if (pricing) usage.costUsd = estimateCostUsd(usage, pricing);
  return usage;
}

/** Convert core `Event` items into eval `TranscriptEvent` entries. */
export function mapSessionEvents(events: readonly Event[]): TranscriptEvent[] {
  const out: TranscriptEvent[] = [];
  for (const e of events) {
    if (e.type === "message") {
      const text = e.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .filter(Boolean)
        .join("\n");
      if (text)
        out.push({
          role: e.role === "assistant" ? "assistant" : "user",
          content: text,
        });
      for (const b of e.content) {
        if (b.type === "tool_use") {
          out.push({
            role: "tool",
            toolName: b.name,
            content: JSON.stringify(b.input ?? {}),
          });
        }
      }
    } else if (e.type === "tool_result") {
      out.push({
        role: "tool",
        toolName: e.name,
        toolResult: e.content,
        ...(e.isError ? { error: e.content } : {}),
      });
    } else if (e.type === "compaction") {
      out.push({ role: "system", content: e.summary, compaction: true });
    } else if (e.type === "error") {
      out.push({ role: "system", error: e.message });
    }
  }
  return out;
}

/**
 * Create a `SessionHostRunner` that executes each eval task against a real
 * model via `@codepilot/core`'s `createSession`.
 */
export function createLiveSessionHostRunner(opts: LiveSessionRunnerOptions = {}): SessionHostRunner {
  const provider = opts.provider ?? process.env.LLM_PROVIDER ?? "anthropic";
  const model = opts.model ?? process.env.LLM_MODEL;
  const apiKey = opts.apiKey ?? process.env.LLM_API_KEY;
  const baseURL = opts.baseURL ?? process.env.LLM_BASE_URL;

  return new SessionHostRunner(
    "session",
    (workspaceDir, task) => {
      const config: CodepilotConfig = {
        permissionMode: "yolo",
        ...opts.config,
        ...task.config,
        ...(provider ? { provider: provider as NonNullable<CodepilotConfig["provider"]> } : {}),
        ...(model ? { model } : {}),
        ...(apiKey ? { apiKey } : {}),
        ...(baseURL ? { baseURL } : {}),
      };
      return createSession({
        cwd: workspaceDir,
        config,
        ...(model ? { model } : {}),
        ...(opts.policies
          ? (() => {
              const policies = opts.policies;
              return {
                agentFactory: (factoryOpts: Parameters<typeof defaultAgentFactory>[0]) =>
                  defaultAgentFactory({
                    ...factoryOpts,
                    ...(policies ? { policies } : {}),
                  }),
              };
            })()
          : {}),
      });
    },
    opts.pricing,
  );
}

import {
  createSession,
  defaultAgentFactory,
  type CodepilotConfig,
  type Event,
  type StepPolicy,
} from "@codepilot/core";
import type { EvalTask } from "../plan.js";
import type { HostRunner, RunnerPartialResult } from "./types.js";
import { estimateCostUsd, type EvalUsage, type ModelPricing, type TranscriptEvent } from "../types.js";

/**
 * Host runner backed by an in-process `Session` from `@codepilot/core`.
 */
export class SessionHostRunner implements HostRunner {
  readonly kind = "session";

  constructor(
    private readonly createSessionFn: (workspaceDir: string, task: EvalTask) => Promise<{
      runPrompt: (prompt: string, cwd: string) => Promise<RunnerPartialResult>;
      dispose: () => Promise<void>;
    }>,
  ) {}

  async run(task: EvalTask, workspaceDir: string): Promise<RunnerPartialResult> {
    const session = await this.createSessionFn(workspaceDir, task);
    try {
      return await session.runPrompt(task.prompt, workspaceDir);
    } finally {
      await session.dispose();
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
      if (text) out.push({ role: e.role === "assistant" ? "assistant" : "user", content: text });
      for (const b of e.content) {
        if (b.type === "tool_use") {
          out.push({ role: "tool", toolName: b.name, content: JSON.stringify(b.input ?? {}) });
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
      out.push({ role: "system", content: `compaction: ${e.summary}` });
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

  return new SessionHostRunner(async (workspaceDir, task) => {
    const config: CodepilotConfig = {
      ...opts.config,
      provider: provider as CodepilotConfig["provider"],
      ...(model ? { model } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(baseURL ? { baseURL } : {}),
      permissionMode: task.category === "permission-deny" ? "ask" : "yolo",
      permissions:
        task.category === "permission-deny"
          ? { deny: ["bash(rm *)", "bash(sudo *)"] }
          : opts.config?.permissions,
    };
    const session = await createSession({
      cwd: workspaceDir,
      config,
      model,
      ...(opts.policies
        ? { agentFactory: (factoryOpts: Parameters<typeof defaultAgentFactory>[0]) => defaultAgentFactory({ ...factoryOpts, policies: opts.policies }) }
        : {}),
    });
    return {
      async runPrompt(prompt: string) {
        const started = Date.now();
        await session.turns.prompt(prompt);
        const events = session.history.getEvents();
        const transcript = mapSessionEvents(events);
        return {
          transcript,
          usage: { ...usageFromEvents(events, opts.pricing), durationMs: Date.now() - started },
        };
      },
      async dispose() {
        await session.lifecycle.dispose();
      },
    };
  });
}

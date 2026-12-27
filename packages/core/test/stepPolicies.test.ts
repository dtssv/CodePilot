import { describe, expect, it } from "vitest";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import {
  defaultStepPolicies,
  noExplorationPolicy,
  noProgressPolicy,
  planStallPolicy,
  rewordedSpinPolicy,
  runAgent,
  windDownPolicy,
  type AgentDeps,
  type PolicyContext,
  type StepOutcomeSummary,
} from "@codepilot/agentloop/agent.js";
import type { TurnProgressState } from "@codepilot/agentloop/agent-run/executeTurnTools.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { Event } from "../src/types.js";

function progress(overrides: Partial<TurnProgressState> = {}): TurnProgressState {
  return {
    planProgressSig: "",
    turnsSincePlanProgress: 0,
    planStalled: false,
    turnsSinceNoProgress: 0,
    turnsSinceNoExploration: 0,
    consecutiveFailureTurns: 0,
    seenReadCommandSigs: new Set<string>(),
    priorIntentText: "",
    rewordedSpin: false,
    ...overrides,
  };
}

function policyCtx(p: TurnProgressState, turn = 1): PolicyContext {
  return {
    turn,
    progress: p,
    carry: {} as PolicyContext["carry"],
    config: {
      planStallTurns: 3,
      windDownAt: Number.POSITIVE_INFINITY,
      remainingNudgeAt: 2,
      maxTurns: Number.POSITIVE_INFINITY,
      subagentSynthesisBonus: false,
      isSubagent: false,
      noProgress: { soft: 2, strong: 4, lock: 0 },
      noExploration: { soft: 2, strong: 4, lock: 0 },
    } as PolicyContext["config"],
  };
}

function outcome(overrides: Partial<StepOutcomeSummary> = {}): StepOutcomeSummary {
  return {
    kind: "continue",
    sawToolCalls: true,
    turnToolSuccesses: 0,
    turnToolFailures: 0,
    dispatched: true,
    toolCallCount: 1,
    assistantText: "",
    planSigBefore: "",
    planProgressSig: "",
    planChanged: false,
    madeDurableProgress: false,
    madeExplorationProgress: false,
    seenReadCommandSigs: new Set<string>(),
    verdicts: [],
    ...overrides,
  };
}

describe("step policies", () => {
  it("planStall: empty/below/at threshold and persistent state", () => {
    const p = progress();
    expect(windDownPolicy.beforeSend?.(policyCtx(p))).toEqual([]);
    p.planProgressSig = "2:1";
    p.turnsSincePlanProgress = 2;
    expect(windDownPolicy.beforeSend?.(policyCtx(p))).toEqual([]);
    p.turnsSincePlanProgress = 3;
    expect(windDownPolicy.beforeSend?.(policyCtx(p))).toEqual([
      {
        kind: "notice",
        text: expect.stringContaining("<plan_stall>"),
        budgetWarning: false,
      },
    ]);
    p.planStalled = true;
    p.turnsSincePlanProgress = 0;
    expect(windDownPolicy.beforeSend?.(policyCtx(p))).toEqual([
      {
        kind: "notice",
        text: expect.stringContaining("<plan_stall>"),
        budgetWarning: false,
      },
    ]);
  });

  it("planStall afterStep counts unchanged plans and resets on plan advance", () => {
    const p = progress({
      planProgressSig: "2:1",
      turnsSincePlanProgress: 1,
      planStalled: true,
    });
    planStallPolicy.afterStep?.(policyCtx(p), outcome({ planSigBefore: "2:1", planProgressSig: "2:1" }));
    expect(p.turnsSincePlanProgress).toBe(2);
    planStallPolicy.afterStep?.(
      policyCtx(p),
      outcome({
        planSigBefore: "2:1",
        planProgressSig: "2:2",
        planChanged: true,
      }),
    );
    expect(p.planProgressSig).toBe("2:2");
    expect(p.turnsSincePlanProgress).toBe(0);
    expect(p.planStalled).toBe(false);
    planStallPolicy.afterStep?.(policyCtx(p), outcome({ dispatched: false, toolCallCount: 0 }));
    expect(p.turnsSincePlanProgress).toBe(0);
  });

  it("windDown: quiet/nudge/lock verdicts and failure-streak accounting", () => {
    const p = progress();
    expect(windDownPolicy.beforeSend?.(policyCtx(p, 1))).toEqual([]);
    const ctx = policyCtx(p, 2);
    ctx.config = { ...ctx.config, windDownAt: 4 } as PolicyContext["config"];
    const nudge = windDownPolicy.beforeSend?.(ctx) ?? [];
    expect(nudge.some((v) => v.kind === "notice" && v.budgetWarning === true)).toBe(true);
    ctx.config = { ...ctx.config, windDownAt: 3 } as PolicyContext["config"];
    const lock = windDownPolicy.beforeSend?.(ctx) ?? [];
    expect(lock.some((v) => v.kind === "lockTools")).toBe(true);
    expect(lock.some((v) => v.kind === "wrapUp")).toBe(true);
    windDownPolicy.afterStep?.(policyCtx(p), outcome({ turnToolFailures: 1 }));
    expect(p.consecutiveFailureTurns).toBe(1);
    windDownPolicy.afterStep?.(policyCtx(p), outcome({ turnToolSuccesses: 1 }));
    expect(p.consecutiveFailureTurns).toBe(0);
  });

  it("rewordedSpin: first/different/similar/blank intents", () => {
    const p = progress();
    rewordedSpinPolicy.afterStep?.(policyCtx(p), outcome({ assistantText: "Inspect parser state machine carefully." }));
    expect(p.rewordedSpin).toBe(false);
    rewordedSpinPolicy.afterStep?.(policyCtx(p), outcome({ assistantText: "Inspect parser state machine carefully." }));
    expect(p.rewordedSpin).toBe(true);
    rewordedSpinPolicy.afterStep?.(policyCtx(p), outcome({ assistantText: "Measure database retry backoff timings." }));
    expect(p.rewordedSpin).toBe(false);
    p.priorIntentText = "keep me";
    rewordedSpinPolicy.afterStep?.(policyCtx(p), outcome({ assistantText: "   " }));
    expect(p.priorIntentText).toBe("keep me");
  });

  it("noProgress: durable/exploration/reworded/no-tool cases", () => {
    const p = progress({ turnsSinceNoProgress: 3 });
    noProgressPolicy.afterStep?.(policyCtx(p), outcome({ madeDurableProgress: true }));
    expect(p.turnsSinceNoProgress).toBe(0);
    noProgressPolicy.afterStep?.(policyCtx(p), outcome({ madeExplorationProgress: true }));
    expect(p.turnsSinceNoProgress).toBe(0);
    p.rewordedSpin = true;
    noProgressPolicy.afterStep?.(policyCtx(p), outcome({ madeExplorationProgress: true }));
    expect(p.turnsSinceNoProgress).toBe(1);
    noProgressPolicy.afterStep?.(policyCtx(p), outcome({ toolCallCount: 0 }));
    expect(p.turnsSinceNoProgress).toBe(1);
    noProgressPolicy.afterStep?.(policyCtx(p), outcome({ dispatched: false }));
    expect(p.turnsSinceNoProgress).toBe(1);
  });

  it("noExploration: durable resets, reads do not, no-tool neutral, seen set commits", () => {
    const p = progress({ turnsSinceNoExploration: 3 });
    noExplorationPolicy.afterStep?.(policyCtx(p), outcome({ madeDurableProgress: true }));
    expect(p.turnsSinceNoExploration).toBe(0);
    noExplorationPolicy.afterStep?.(policyCtx(p), outcome({ madeExplorationProgress: true }));
    expect(p.turnsSinceNoExploration).toBe(1);
    noExplorationPolicy.afterStep?.(policyCtx(p), outcome({ toolCallCount: 0 }));
    expect(p.turnsSinceNoExploration).toBe(1);
    noExplorationPolicy.afterStep?.(policyCtx(p), outcome({ seenReadCommandSigs: new Set(["sig"]) }));
    expect([...p.seenReadCommandSigs]).toEqual(["sig"]);
  });
});

class MockProvider implements ChatProvider {
  readonly name = "mock";
  defaultModel = "mock-large";
  smallModel = "mock-small";
  responses: StreamEvent[][] = [];
  private idx = 0;
  async *stream(_opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    const plan = this.responses[this.idx++] ?? [
      { kind: "text_delta", messageId: "m", text: "done" },
      { kind: "done", finishReason: "stop" },
    ];
    for (const ev of plan) yield ev;
  }
}

describe("step policy ablation", () => {
  it("removing noProgress zeroes its notice verdicts while persisted events stay unchanged", async () => {
    const run = async (policies?: typeof defaultStepPolicies) => {
      const dir = mkdtempSync(join(tmpdir(), "policy-ablate-"));
      const tools = new ToolRegistry();
      tools.register({
        name: "echo",
        description: "echo",
        inputSchema: z.object({ x: z.string() }),
        permission: "read",
        async execute() {
          return { content: "echoed" };
        },
      });
      const provider = new MockProvider();
      provider.responses = Array.from(
        { length: 4 },
        (_, i) =>
          [
            {
              kind: "tool_call",
              messageId: `m${i}`,
              toolCall: {
                type: "tool_use",
                id: `t${i}`,
                name: "echo",
                input: { x: `${i}` },
              },
            },
            { kind: "done", finishReason: "stop" },
          ] as StreamEvent[],
      );
      const seen: Event[] = [];
      const deps: AgentDeps = {
        provider,
        tools,
        artifacts: new ArtifactStore(join(dir, ".codepilot", "artifacts")),
        permissions: new PermissionEngine({ permissionMode: "yolo" }),
        redactText: redactSecrets,
        config: {
          provider: "anthropic",
          convergence: {
            noProgressSoft: 1,
            noProgressStrong: 2,
            noProgressLock: 0,
            noExplorationSoft: Number.POSITIVE_INFINITY,
            noExplorationStrong: Number.POSITIVE_INFINITY,
            noExplorationLock: 0,
          },
        } as AgentDeps["config"],
        cwd: dir,
        onEvent: async (e) => {
          seen.push(e);
        },
      };
      const result = await runAgent({ history: [], userText: "go" }, deps, policies ? { policies } : undefined);
      rmSync(dir, { recursive: true, force: true });
      return { result, seen };
    };

    const baseline = await run();
    const ablated = await run(defaultStepPolicies.filter((p) => p.name !== "noProgress"));
    const notices = (events: Event[]) => events.filter((e) => e.type === "policy_verdict" && e.policy === "windDown" && e.verdict === "notice");
    expect(notices(baseline.seen).length).toBeGreaterThan(0);
    expect(notices(ablated.seen)).toHaveLength(0);
    expect(ablated.result.events.map((e) => e.type)).toEqual(baseline.result.events.map((e) => e.type));
  });
});

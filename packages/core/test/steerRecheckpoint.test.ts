// Post-compression steering re-checkpoint: steering that lands while
// prepareSendView compresses must reach the FIRST provider send of the turn —
// not wait a whole extra roundtrip for the next turn-top drain.

import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runAgent } from "@codepilot/agentloop/agent.js";
import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import { ToolRegistry } from "@codepilot/toolkernel/types.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "../src/types.js";
import { redactSecrets } from "@codepilot/trust/redact.js";

class OneShotProvider implements ChatProvider {
  readonly name = "mock";
  defaultModel = "mock-large";
  smallModel = "mock-small";
  calls: StreamChatOptions[] = [];
  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls.push(opts);
    yield { kind: "text_delta", messageId: "m", text: "answer" };
    yield { kind: "done", finishReason: "stop" };
  }
}

function deps(cwd: string, provider: ChatProvider, extra: Partial<AgentDeps> = {}): AgentDeps {
  return {
    provider,
    tools: new ToolRegistry(),
    artifacts: new ArtifactStore(join(cwd, ".codepilot", "artifacts")),
    permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
    redactText: redactSecrets,
    config: { provider: "anthropic" },
    cwd,
    maxTurns: 5,
    systemPrompt: { staticPrefix: "SYS", dynamicSuffix: "" },
    ...extra,
  };
}

function messagesText(opts: StreamChatOptions): string {
  return opts.messages
    .map((m) =>
      m.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .join(" "),
    )
    .join("\n");
}

describe("post-compression steering re-checkpoint", () => {
  it("a steer arriving mid-preparation reaches the FIRST provider send", async () => {
    const dir = mkdtempSync(join(tmpdir(), "resteer-"));
    const emitted: Event[] = [];
    try {
      const provider = new OneShotProvider();
      // Deterministic mid-preparation arrival: the first turn-top drain finds
      // an empty mailbox and ARMS it — in program order that drain completes
      // before prepareSendView runs, so the checkpoint sees the steer exactly
      // as if it had landed during compression.
      let armed: { text: string; source: "user" }[] = [];
      const drainSteering: NonNullable<AgentDeps["drainSteering"]> = () => {
        if (armed.length === 0) {
          armed = [{ text: "actually, use the OTHER api", source: "user" }];
          return [];
        }
        const out = armed;
        armed = [];
        return out as never;
      };
      const peekSteering = () => armed.length > 0;

      const result = await runAgent(
        { userText: "original question", history: [] },
        deps(dir, provider, {
          drainSteering: drainSteering as never,
          peekSteering,
        }),
      );
      void result;

      // The discriminating assertion: pre-checkpoint behavior sends turn one's
      // request WITHOUT the correction and surfaces it one roundtrip later;
      // post-checkpoint the very first send already carries it.
      expect(provider.calls.length).toBeGreaterThan(0);
      expect(messagesText(provider.calls[0]!)).toContain("actually, use the OTHER api");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resteer does not spend turn budget: the re-run keeps the same turn number", async () => {
    const dir = mkdtempSync(join(tmpdir(), "resteer-budget-"));
    try {
      const provider = new OneShotProvider();
      const observed: Event[] = [];
      let armed: { text: string; source: "user" }[] = [];
      const drainSteering: NonNullable<AgentDeps["drainSteering"]> = () => {
        if (armed.length === 0) {
          armed = [{ text: "correction", source: "user" }];
          return [];
        }
        const out = armed;
        armed = [];
        return out as never;
      };
      await runAgent(
        { userText: "question", history: [] },
        deps(dir, provider, {
          drainSteering: drainSteering as never,
          peekSteering: () => armed.length > 0,
          onEvent: async (e) => {
            observed.push(e);
          },
        }),
      );
      const turnBudgets = observed.filter((e) => e.type === "turn_budget") as Array<
        Event & { turn: number }
      >;
      // The resteered preparation emitted turn 0 twice: once for the abandoned
      // preparation, once for the re-run — proof the counter rewound instead
      // of burning budget on a sendless turn.
      const zeros = turnBudgets.filter((e) => e.turn === 0);
      expect(zeros.length).toBeGreaterThanOrEqual(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a host whose peek/drain disagree degrades instead of spinning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "resteer-cap-"));
    try {
      const provider = new OneShotProvider();
      // Pathological host: peek true during preparation, drain forever empty.
      // (Peek must eventually clear or even the end-of-turn machinery cannot
      // finalize — that is a sicker host than the cap exists for.) The streak
      // cap must bound sendless re-turns at 8 and then send regardless.
      let peeks = 0;
      const observed: Event[] = [];
      await runAgent(
        { userText: "question", history: [] },
        deps(dir, provider, {
          drainSteering: (() => []) as never,
          peekSteering: () => {
            peeks += 1;
            return peeks <= 20;
          },
          onEvent: async (e) => {
            observed.push(e);
          },
        }),
      );
      // The essential degradation proof: despite 8 sendless resteers the run
      // DID reach the provider (cap fell through to a normal send) and then
      // completed — never spun.
      expect(provider.calls.length).toBeGreaterThanOrEqual(1);
      // Every resteer emits one turn_budget for turn 0: 8 capped resteers plus
      // the one preparation that finally sent — bounded, never a spin.
      const zeros = observed.filter(
        (e) => e.type === "turn_budget" && (e as Event & { turn: number }).turn === 0,
      );
      expect(zeros.length).toBeLessThanOrEqual(10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

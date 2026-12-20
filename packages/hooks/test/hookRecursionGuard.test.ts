// Agent-type hooks spawn sub-agents whose own tool calls flow back through
// the same engine. Without a recursion guard, an agent hook matching those
// nested tool calls spawns another sub-agent, which fires the hook again —
// unbounded nesting with real provider spend per level. The guard must be
// precise: async-context-scoped, so independent concurrent hook executions
// outside the spawning chain are unaffected.

import { describe, expect, it } from "vitest";
import { HookEngine } from "../src/hookEngine.js";

function engineWithAgentHook(agentResolver: (objective: string) => Promise<string>): HookEngine {
  const engine = new HookEngine(
    { PreToolUse: [{ matcher: "*", agent: "inspect this tool call" }] },
    process.cwd(),
  );
  engine.setTrustInert();
  engine.setResolvers({ agent: agentResolver });
  return engine;
}

const ALLOW = JSON.stringify({ decision: "allow" });

describe("agent hook recursion guard", () => {
  it("suppresses agent hooks re-entered from inside an agent hook execution", async () => {
    let agentCalls = 0;
    let nestedFireCompleted = false;
    const engine = engineWithAgentHook(async () => {
      agentCalls++;
      // The hook-spawned sub-agent's tool calls re-enter the same engine.
      const nested = await engine.runPreToolUse("read_file", { path: "x" });
      nestedFireCompleted = nested !== undefined;
      return ALLOW;
    });

    await engine.runPreToolUse("bash", { command: "ls" });

    expect(nestedFireCompleted).toBe(true);
    // Outer invocation only — the nested fire must not recurse into the agent.
    expect(agentCalls).toBe(1);
  });

  it("still runs non-agent hooks inside the suppressed context", async () => {
    let promptCalls = 0;
    const engine = new HookEngine(
      {
        PreToolUse: [
          { matcher: "*", agent: "inspect" },
          { matcher: "*", prompt: "judge" },
        ],
      },
      process.cwd(),
    );
    engine.setTrustInert();
    engine.setResolvers({
      agent: async () => {
        await engine.runPreToolUse("read_file", {});
        return ALLOW;
      },
      prompt: async () => {
        promptCalls++;
        return ALLOW;
      },
    });

    await engine.runPreToolUse("bash", {});
    // Top-level fire: both hooks run once. Nested fire: agent suppressed but
    // the prompt hook must still execute — suppression targets the recursion
    // channel, not hooks that cannot spawn agents.
    expect(promptCalls).toBe(2);
  });

  it("does not suppress independent concurrent executions outside the spawning chain", async () => {
    let agentCalls = 0;
    let releaseOuter!: () => void;
    const outerGate = new Promise<void>((resolve) => {
      releaseOuter = resolve;
    });
    let firstCall = true;
    const engine = engineWithAgentHook(async () => {
      agentCalls++;
      if (firstCall) {
        firstCall = false;
        await outerGate;
      }
      return ALLOW;
    });

    const outer = engine.runPreToolUse("bash", {});
    // Give the outer resolver a tick to enter its gate.
    await new Promise((r) => setTimeout(r, 10));
    // An unrelated top-level fire while the outer agent hook is still
    // in-flight is NOT recursion — it must run its agent hook normally.
    await engine.runPreToolUse("write_file", {});
    expect(agentCalls).toBe(2);
    releaseOuter();
    await outer;
    expect(agentCalls).toBe(2);
  });

  it("agent hooks fire normally again after the guarded execution completes", async () => {
    let agentCalls = 0;
    const engine = engineWithAgentHook(async () => {
      agentCalls++;
      if (agentCalls === 1) await engine.runPreToolUse("read_file", {});
      return ALLOW;
    });

    await engine.runPreToolUse("bash", {});
    await engine.runPreToolUse("bash", {});
    // First fire: outer only (nested suppressed). Second fire: fresh top-level.
    expect(agentCalls).toBe(2);
  });
});

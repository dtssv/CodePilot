import { describe, expect, it } from "vitest";
import { faceify } from "./sessionFake.js";

import { handleShowCost } from "../src/ui/app/handlersIntrospection.js";

describe("/cost sub-agent attribution", () => {
  it("renders direct and per-member delegated cost rows", async () => {
    const actions: Array<{ type: string; text?: string }> = [];
    const host = {
      session: faceify({
        getUsage: () => ({
          input: 600,
          output: 60,
          cacheRead: 30,
          cacheWrite: 0,
          costUSD: 0.06,
          unpricedEvents: 0,
          direct: {
            input: 100,
            output: 10,
            cacheRead: 0,
            cacheWrite: 0,
            costUSD: 0.01,
          },
          subagents: {
            input: 500,
            output: 50,
            cacheRead: 30,
            cacheWrite: 0,
            costUSD: 0.05,
          },
          subagentRows: [
            {
              parentToolCallId: "team_call",
              subagentSessionId: "sub_1",
              agentType: "worker",
              model: "child-model",
              teamRole: "specialist",
              teamMember: "sec",
              events: 1,
              usage: {
                input: 500,
                output: 50,
                cacheRead: 30,
                cacheWrite: 0,
                costUSD: 0.05,
              },
            },
          ],
        }),
      }),
      dispatch: (a: { type: string; text?: string }) => actions.push(a),
    } as never;

    await handleShowCost({ kind: "show-cost" }, host);
    const text = actions[0]?.text ?? "";
    expect(text).toContain("Session cost: $0.0600");
    expect(text).toContain("direct: $0.0100");
    expect(text).toContain("sub-agents: $0.0500");
    expect(text).toContain("sec (specialist) · child-model: $0.0500");
    expect(text).toContain("input 500 · output 50");
  });

  it("renders the tree budget pool state when configured", async () => {
    const actions: Array<{ type: string; text?: string }> = [];
    const host = {
      session: faceify({
        getUsage: () => ({
          input: 100,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          costUSD: 0.01,
          unpricedEvents: 0,
          direct: {
            input: 100,
            output: 10,
            cacheRead: 0,
            cacheWrite: 0,
            costUSD: 0.01,
          },
          subagents: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          subagentRows: [],
          treeBudget: { budgetUsd: 5, usd: 5.5, exceeded: true },
        }),
      }),
      dispatch: (a: { type: string; text?: string }) => actions.push(a),
    } as never;

    await handleShowCost({ kind: "show-cost" }, host);
    const text = actions[0]?.text ?? "";
    expect(text).toContain("tree budget: $5.5000 of $5.00 spent (exhausted $0.0000)");
  });

  it("omits the tree budget line when no pool is configured", async () => {
    const actions: Array<{ type: string; text?: string }> = [];
    const host = {
      session: faceify({
        getUsage: () => ({
          input: 100,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          costUSD: 0.01,
          unpricedEvents: 0,
          direct: {
            input: 100,
            output: 10,
            cacheRead: 0,
            cacheWrite: 0,
            costUSD: 0.01,
          },
          subagents: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          subagentRows: [],
        }),
      }),
      dispatch: (a: { type: string; text?: string }) => actions.push(a),
    } as never;

    await handleShowCost({ kind: "show-cost" }, host);
    const text = actions[0]?.text ?? "";
    expect(text).not.toContain("tree budget");
  });
});

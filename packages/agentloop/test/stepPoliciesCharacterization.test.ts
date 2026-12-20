// Leaf-ownership characterization for the convergence/stall step policies —
// the doom-loop guardrail semantics. P4 item 5 migration. These policies are
// pure stateful units: beforeSend reads snapshots, afterStep mutates the
// run-owned progress bag. Tests pin the exact accounting matrices.
import { describe, expect, test } from "vitest";
import { questionSimilarity, QUESTION_SIMILARITY_THRESHOLD } from "@codepilot/agentkernel/doomLoop.js";
import { planStallPolicy, rewordedSpinPolicy, noProgressPolicy, noExplorationPolicy } from "../src/stepPolicies.js";

function progress(overrides: Record<string, unknown> = {}): never {
  return {
    turnsSinceNoProgress: 0,
    turnsSinceNoExploration: 0,
    rewordedSpin: false,
    priorIntentText: "",
    seenReadCommandSigs: new Set<string>(),
    planProgressSig: "",
    planStalled: false,
    turnsSincePlanProgress: 0,
    consecutiveFailureTurns: 0,
    ...overrides,
  } as never;
}

function outcome(overrides: Record<string, unknown> = {}): never {
  return {
    kind: "continue",
    sawToolCalls: true,
    turnToolSuccesses: 1,
    turnToolFailures: 0,
    dispatched: true,
    toolCallCount: 1,
    assistantText: "",
    planSigBefore: "sig",
    planProgressSig: "sig",
    planChanged: false,
    madeDurableProgress: false,
    madeExplorationProgress: false,
    seenReadCommandSigs: new Set<string>(),
    verdicts: [],
    ...overrides,
  } as never;
}

function ctxFor(p: unknown, config: Record<string, unknown> = {}): never {
  return { turn: 1, progress: p, carry: {}, config: { planStallTurns: 3, ...config } } as never;
}

describe("questionSimilarity — Jaccard bigram semantics", () => {
  test("identical strings score 1; disjoint strings score 0", () => {
    expect(questionSimilarity("abcdef", "abcdef")).toBe(1);
    expect(questionSimilarity("aaaa", "zzzz")).toBe(0);
  });
  test("near-verbatim restatements cross the re-ask threshold; genuinely different text does not", () => {
    const a = "I will now update the config file with the new settings";
    const reworded = "I will now update the config file with the new setting";
    const different = "the build failure comes from a missing type export";
    expect(questionSimilarity(a, reworded)).toBeGreaterThanOrEqual(QUESTION_SIMILARITY_THRESHOLD);
    expect(questionSimilarity(a, different)).toBeLessThan(QUESTION_SIMILARITY_THRESHOLD);
  });
  test("edge shapes: empty strings score 0 against anything, single chars are compared as themselves", () => {
    expect(questionSimilarity("", "abc")).toBe(0);
    expect(questionSimilarity("x", "x")).toBe(1);
    expect(questionSimilarity("x", "y")).toBe(0);
  });
});

describe("rewordedSpinPolicy — near-verbatim restatement vetoes exploration reset", () => {
  test("a restated intention sets rewordedSpin and tracks the new intent", () => {
    const p = progress({ priorIntentText: "I will now update the config file with the new settings" });
    rewordedSpinPolicy.afterStep!(
      ctxFor(p),
      outcome({ assistantText: "I will now update the config file with the new setting" }),
    );
    expect((p as { rewordedSpin: boolean }).rewordedSpin).toBe(true);
    expect((p as { priorIntentText: string }).priorIntentText).toBe("I will now update the config file with the new setting");
  });
  test("genuinely different text clears the flag", () => {
    const p = progress({ priorIntentText: "I will now update the config file with the new settings" });
    rewordedSpinPolicy.afterStep!(ctxFor(p), outcome({ assistantText: "the build failure comes from a missing type export" }));
    expect((p as { rewordedSpin: boolean }).rewordedSpin).toBe(false);
  });
  test("an undispatched step never mutates anything", () => {
    const p = progress({ priorIntentText: "x" });
    rewordedSpinPolicy.afterStep!(ctxFor(p), outcome({ dispatched: false, assistantText: "x" }));
    expect((p as { rewordedSpin: boolean }).rewordedSpin).toBe(false);
  });
});

describe("noProgressPolicy — the write ladder accounting", () => {
  test("durable progress resets; reworded-spin exploration does NOT count as forward motion", () => {
    const p = progress({ turnsSinceNoProgress: 5, rewordedSpin: true });
    noProgressPolicy.afterStep!(ctxFor(p), outcome({ madeExplorationProgress: true }));
    expect((p as { turnsSinceNoProgress: number }).turnsSinceNoProgress).toBe(6);
    const p2 = progress({ turnsSinceNoProgress: 5 });
    noProgressPolicy.afterStep!(ctxFor(p2), outcome({ madeDurableProgress: true }));
    expect((p2 as { turnsSinceNoProgress: number }).turnsSinceNoProgress).toBe(0);
  });
  test("tool-less turns neither reset nor extend the ladder", () => {
    const p = progress({ turnsSinceNoProgress: 4 });
    noProgressPolicy.afterStep!(ctxFor(p), outcome({ toolCallCount: 0 }));
    expect((p as { turnsSinceNoProgress: number }).turnsSinceNoProgress).toBe(4);
  });
});

describe("noExplorationPolicy — synthesis pressure accounting", () => {
  test("durable writes reset; forward reads still accrue pressure here", () => {
    const p = progress({ turnsSinceNoExploration: 3 });
    noExplorationPolicy.afterStep!(ctxFor(p), outcome({ madeExplorationProgress: true }));
    expect((p as { turnsSinceNoExploration: number }).turnsSinceNoExploration).toBe(4);
    const p2 = progress({ turnsSinceNoExploration: 3 });
    noExplorationPolicy.afterStep!(ctxFor(p2), outcome({ madeDurableProgress: true }));
    expect((p2 as { turnsSinceNoExploration: number }).turnsSinceNoExploration).toBe(0);
  });
  test("read-command signatures are replaced per step, not accumulated", () => {
    const p = progress();
    noExplorationPolicy.afterStep!(ctxFor(p), outcome({ seenReadCommandSigs: new Set(["a", "b"]) }));
    expect((p as { seenReadCommandSigs: Set<string> }).seenReadCommandSigs.size).toBe(2);
    noExplorationPolicy.afterStep!(ctxFor(p), outcome({ seenReadCommandSigs: new Set(["c"]) }));
    const sigs = (p as { seenReadCommandSigs: Set<string> }).seenReadCommandSigs;
    expect(sigs.size).toBe(1);
    expect(sigs.has("c")).toBe(true);
  });
});

describe("planStallPolicy — stall streak and notice", () => {
  test("a plan advance clears the streak; an unchanged signature with tool calls extends it", () => {
    const p = progress({ planProgressSig: "sig", turnsSincePlanProgress: 2 });
    planStallPolicy.afterStep!(ctxFor(p), outcome({ planChanged: true, planProgressSig: "new" }));
    expect((p as { turnsSincePlanProgress: number }).turnsSincePlanProgress).toBe(0);
    expect((p as { planProgressSig: string }).planProgressSig).toBe("new");
    planStallPolicy.afterStep!(ctxFor(p), outcome({ planSigBefore: "new", planProgressSig: "new" }));
    expect((p as { turnsSincePlanProgress: number }).turnsSincePlanProgress).toBe(1);
  });
  test("the notice fires once the stall threshold is reached", () => {
    const p = progress({ planProgressSig: "sig", turnsSincePlanProgress: 3 });
    const verdicts = planStallPolicy.beforeSend!(ctxFor(p, { planStallTurns: 3 }));
    expect(verdicts.length).toBe(1);
    expect(verdicts[0]?.kind).toBe("notice");
    const p2 = progress({ planProgressSig: "sig", turnsSincePlanProgress: 1 });
    expect(planStallPolicy.beforeSend!(ctxFor(p2, { planStallTurns: 3 }))).toEqual([]);
  });
});

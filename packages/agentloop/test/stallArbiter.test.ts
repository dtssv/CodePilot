import { describe, expect, it } from "vitest";
import { arbitrateStallSignals } from "../src/agent-run/stallArbiter.js";

describe("arbitrateStallSignals", () => {
  it("returns a quiet decision when no detector fired", () => {
    expect(arbitrateStallSignals([])).toEqual({
      lockToolsThisTurn: false,
      wrapUpTrailingUser: undefined,
      budgetWarning: false,
      notices: [],
    });
  });

  it("lets a lock win over notices and emits no runtime notice", () => {
    const d = arbitrateStallSignals([
      { kind: "progress_soft", lock: false, notice: "soft" },
      { kind: "progress_lock", lock: true, wrapUp: "stop" },
      { kind: "consecutive_failure", lock: false, notice: "fail" },
    ]);
    expect(d.lockToolsThisTurn).toBe(true);
    expect(d.wrapUpTrailingUser).toBe("stop");
    expect(d.notices).toEqual([]);
  });

  it("emits at most one notice, preferring consecutive failure over a soft stall", () => {
    const d = arbitrateStallSignals([
      { kind: "progress_soft", lock: false, notice: "soft" },
      { kind: "consecutive_failure", lock: false, notice: "fail" },
      { kind: "budget_warning", lock: false, notice: "budget" },
    ]);
    expect(d.notices).toEqual(["fail"]);
    expect(d.budgetWarning).toBe(true);
  });

  it("emits at most one notice when doom-loop and plan-stall both fire", () => {
    const d = arbitrateStallSignals([
      { kind: "plan_stall", lock: false, notice: "plan" },
      { kind: "doom_loop", lock: false, notice: "doom" },
      { kind: "progress_soft", lock: false, notice: "soft" },
    ]);
    expect(d.notices).toEqual(["doom"]);
  });
});

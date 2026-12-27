import { describe, expect, it } from "vitest";
import {
  classifyStopReasonExit,
  EXIT_BUDGET_EXHAUSTED,
  EXIT_ERROR,
  EXIT_INTERRUPTED,
  EXIT_MODEL_ERROR,
  EXIT_OK,
  EXIT_PERMISSION_DENIED,
} from "../src/exitCodes.js";

const clean = {
  budgetExceeded: false,
  providerFailure: false,
  permissionDenied: false,
  producedOutput: true,
  failed: false,
};

describe("classifyStopReasonExit", () => {
  it("completed uses frame classification", () => {
    expect(classifyStopReasonExit("completed", clean)).toBe(EXIT_OK);
    expect(
      classifyStopReasonExit("completed", {
        ...clean,
        producedOutput: false,
        permissionDenied: true,
      }),
    ).toBe(EXIT_PERMISSION_DENIED);
  });

  it("user_stop is interrupted", () => {
    expect(classifyStopReasonExit("user_stop", clean)).toBe(EXIT_INTERRUPTED);
  });

  it("budget stop reasons exit budget-exhausted", () => {
    expect(classifyStopReasonExit("turn_budget", clean)).toBe(EXIT_BUDGET_EXHAUSTED);
    expect(classifyStopReasonExit("cost_budget", clean)).toBe(EXIT_BUDGET_EXHAUSTED);
    expect(classifyStopReasonExit("token_budget", clean)).toBe(EXIT_BUDGET_EXHAUSTED);
  });

  it("provider-originated stop reasons exit model-error", () => {
    expect(classifyStopReasonExit("content_policy", clean)).toBe(EXIT_MODEL_ERROR);
    expect(classifyStopReasonExit("certificate", clean)).toBe(EXIT_MODEL_ERROR);
    expect(classifyStopReasonExit("retry_exhausted", clean)).toBe(EXIT_MODEL_ERROR);
  });

  it("error without provider evidence is a generic error", () => {
    expect(classifyStopReasonExit("error", { ...clean, producedOutput: false })).toBe(EXIT_ERROR);
  });

  it("missing stopReason falls back to frames", () => {
    expect(classifyStopReasonExit(undefined, { ...clean, failed: true })).toBe(EXIT_ERROR);
  });
});

// ResumeLadder acceptance: the text-only turn-end decision ordering and the
// bounded counters are provable without a provider. Ordering is semantic —
// empty-stop before pseudo-tool before plan-soft before steer-continue.

import { describe, expect, it } from "vitest";
import { ResumeLadder } from "@codepilot/agentloop/agent-run/resumePolicy.js";
import {
  MAX_EMPTY_STOP_RESUMES,
  MAX_PSEUDO_TOOL_RESUMES,
  MAX_PLAN_SOFT_RESUMES,
  MAX_TRUNCATION_RESUMES,
} from "@codepilot/agentloop/agent-resume.js";

function args(overrides: Record<string, unknown> = {}) {
  return {
    sawError: null,
    trimmed: "some text",
    sawToolCalls: true,
    lockToolsThisTurn: false,
    planUnfinished: false,
    waitingForUser: false,
    pseudoToolCall: false,
    steerPending: false,
    ...overrides,
  } as Parameters<ResumeLadder["decideTextOnlyEnd"]>[0];
}

describe("ResumeLadder truncation streak", () => {
  it("increments on truncation and resets on a clean finish", () => {
    const l = new ResumeLadder();
    l.noteTruncated(true);
    l.noteTruncated(true);
    expect(l.truncatedInARow).toBe(2);
    l.noteTruncated(false);
    expect(l.truncatedInARow).toBe(0);
  });

  it("stays within budget exactly MAX_TRUNCATION_RESUMES times", () => {
    const l = new ResumeLadder();
    for (let i = 0; i < MAX_TRUNCATION_RESUMES; i++) {
      l.noteTruncated(true);
      expect(l.mayResumeTruncation()).toBe(true);
    }
    l.noteTruncated(true);
    expect(l.mayResumeTruncation()).toBe(false);
  });
});

describe("ResumeLadder.decideTextOnlyEnd ordering and bounds", () => {
  it("a healthy text-only turn with no open loops ends final", () => {
    const l = new ResumeLadder();
    expect(l.decideTextOnlyEnd(args()).kind).toBe("final");
  });

  it("empty successful stop resumes exactly MAX_EMPTY_STOP_RESUMES times then goes final", () => {
    const l = new ResumeLadder();
    for (let i = 0; i < MAX_EMPTY_STOP_RESUMES; i++) {
      const d = l.decideTextOnlyEnd(args({ trimmed: "" }));
      expect(d.kind).toBe("resume");
      if (d.kind === "resume") expect(d.cause).toBe("empty_stop");
    }
    expect(l.decideTextOnlyEnd(args({ trimmed: "" })).kind).toBe("final");
  });

  it("pseudo-tool markup resumes exactly MAX_PSEUDO_TOOL_RESUMES times then goes final", () => {
    const l = new ResumeLadder();
    for (let i = 0; i < MAX_PSEUDO_TOOL_RESUMES; i++) {
      const d = l.decideTextOnlyEnd(args({ pseudoToolCall: true }));
      expect(d.kind).toBe("resume");
      if (d.kind === "resume") expect(d.cause).toBe("pseudo_tool");
    }
    expect(l.decideTextOnlyEnd(args({ pseudoToolCall: true })).kind).toBe("final");
  });

  it("unfinished plan soft-resumes up to MAX_PLAN_SOFT_RESUMES times", () => {
    const l = new ResumeLadder();
    for (let i = 0; i < MAX_PLAN_SOFT_RESUMES; i++) {
      const d = l.decideTextOnlyEnd(args({ planUnfinished: true }));
      expect(d.kind).toBe("resume");
      if (d.kind === "resume") expect(d.cause).toBe("plan_soft");
    }
    expect(l.decideTextOnlyEnd(args({ planUnfinished: true })).kind).toBe("final");
  });

  it("plan-soft is suppressed when tools are locked or the user was asked", () => {
    const locked = new ResumeLadder();
    expect(locked.decideTextOnlyEnd(args({ planUnfinished: true, lockToolsThisTurn: true })).kind).toBe("final");
    const waiting = new ResumeLadder();
    expect(waiting.decideTextOnlyEnd(args({ planUnfinished: true, waitingForUser: true })).kind).toBe("final");
  });

  it("plan-soft requires earlier tool calls — a never-acted plan does not spin", () => {
    const l = new ResumeLadder();
    expect(l.decideTextOnlyEnd(args({ planUnfinished: true, sawToolCalls: false })).kind).toBe("final");
  });

  it("any error kills every resume path — the run ends instead of nudging", () => {
    const l = new ResumeLadder();
    expect(l.decideTextOnlyEnd(args({ sawError: "boom", trimmed: "" })).kind).toBe("final");
    expect(l.decideTextOnlyEnd(args({ sawError: "boom", pseudoToolCall: true })).kind).toBe("final");
    expect(l.decideTextOnlyEnd(args({ sawError: "boom", planUnfinished: true })).kind).toBe("final");
    expect(l.decideTextOnlyEnd(args({ sawError: "boom", steerPending: true })).kind).toBe("final");
  });

  it("a pending steer keeps the run alive without consuming any counter", () => {
    const l = new ResumeLadder();
    expect(l.decideTextOnlyEnd(args({ steerPending: true })).kind).toBe("continue");
    // Still final-prone afterwards: no counter was burned by the continue.
    expect(l.decideTextOnlyEnd(args()).kind).toBe("final");
  });

  it("empty-stop outranks plan-soft when both apply", () => {
    const l = new ResumeLadder();
    const d = l.decideTextOnlyEnd(args({ trimmed: "", planUnfinished: true }));
    expect(d.kind).toBe("resume");
    if (d.kind === "resume") expect(d.cause).toBe("empty_stop");
  });
});

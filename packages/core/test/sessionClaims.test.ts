import { describe, expect, it } from "vitest";
import {
  countResume,
  interruptedClaimResumeNote,
} from "../src/session/session-claims.js";
import type { Event } from "../src/types.js";

describe("session claims helpers", () => {
  it("counts fingerprint seals inside the resume window", () => {
    const now = 100_000;
    const events: Event[] = [
      {
        type: "status",
        status: "running",
        claim: {
          executionId: "e1",
          turn: 1,
          model: "m",
          fingerprint: "fp",
          startedAt: now - 1_000,
        },
      } as Event,
      { type: "status", status: "idle" } as Event,
      {
        type: "status",
        status: "running",
        claim: {
          executionId: "e2",
          turn: 2,
          model: "m",
          fingerprint: "fp",
          startedAt: now - 500,
        },
      } as Event,
      { type: "status", status: "idle" } as Event,
    ];
    expect(countResume(events, "fp", { now, windowMs: 10_000 })).toBe(2);
    expect(countResume(events, "other", { now })).toBe(0);
  });

  it("mentions lastSeq in the resume note when present", () => {
    const note = interruptedClaimResumeNote({
      lastSeq: 42,
      phase: "tools",
    });
    expect(note).toContain("event index 42");
    expect(note).toContain('"tools"');
    expect(note).toContain("untrustworthy");
  });
});

// sessionId names files under ~/.codepilot/sessions — the wire boundary
// rejects separators/traversal before the id can reach the session layer.

import { describe, expect, it } from "vitest";
import { SessionSetModelParamsSchema, SessionInvocationLedgerParamsSchema, SessionResumeParamsSchema } from "../src/server/wireSchemas.js";

describe("wire sessionId validation", () => {
  it("accepts a normal id", () => {
    const r = SessionSetModelParamsSchema.safeParse({
      sessionId: "2026-11-29T04-14-50-037Z_ab43aedf",
      model: "m",
    });
    expect(r.success).toBe(true);
  });

  it("rejects traversal and separators", () => {
    for (const bad of ["../x", "a/b", "a\\b", "", "a b"]) {
      const r = SessionSetModelParamsSchema.safeParse({
        sessionId: bad,
        model: "m",
      });
      expect(r.success).toBe(false);
    }
  });

  it("validates invocation ledger params at the wire boundary", () => {
    expect(
      SessionInvocationLedgerParamsSchema.safeParse({
        sessionId: "2026-11-29T04-14-50-037Z_ab43aedf",
      }).success,
    ).toBe(true);
    expect(SessionInvocationLedgerParamsSchema.safeParse({ sessionId: "../x" }).success).toBe(false);
  });

  it("rejects on optional-sessionId schemas too", () => {
    const r = SessionResumeParamsSchema.safeParse({
      sessionId: "../etc/passwd",
    });
    expect(r.success).toBe(false);
  });
});

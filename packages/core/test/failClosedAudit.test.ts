import { describe, expect, it } from "vitest";
import { undeclaredFailClosedHooks } from "@codepilot/hooks/failClosedAudit.js";

describe("undeclaredFailClosedHooks migration audit", () => {
  it("names decision-gate entries riding the fail-open default", () => {
    const out = undeclaredFailClosedHooks({
      PreToolUse: [{ matcher: "bash", command: "./guard.sh" }],
    } as never);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ event: "PreToolUse", matcher: "bash" });
  });

  it("explicit failClosed on the entry silences the nudge", () => {
    const out = undeclaredFailClosedHooks({
      PreToolUse: [{ matcher: "bash", command: "./guard.sh", failClosed: false }],
    } as never);
    expect(out).toHaveLength(0);
  });

  it("event-level failPolicy coverage silences the nudge", () => {
    const out = undeclaredFailClosedHooks({
      PreToolUse: [{ matcher: "bash", command: "./guard.sh" }],
      failPolicy: { PreToolUse: "closed" },
    } as never);
    expect(out).toHaveLength(0);
  });

  it("observer-mode entries never need the declaration", () => {
    const out = undeclaredFailClosedHooks({
      PreToolUse: [{ matcher: "bash", command: "./audit.sh", mode: "observer" }],
    } as never);
    expect(out).toHaveLength(0);
  });

  it("notification-grade events are out of scope entirely", () => {
    const out = undeclaredFailClosedHooks({
      PostToolUse: [{ matcher: "*", command: "./log.sh" }],
    } as never);
    expect(out).toHaveLength(0);
  });

  it("empty/missing config yields nothing", () => {
    expect(undeclaredFailClosedHooks(undefined)).toHaveLength(0);
    expect(undeclaredFailClosedHooks({} as never)).toHaveLength(0);
  });
});

// Batch idle detection: the LAST status event in a batch decides whether the
// session is idle, because an idle marker followed by more work means the
// session is busy again. Busy is only cleared here, never set.

import type { Event } from "@codepilot/core";
import { describe, expect, it } from "vitest";
import { batchEndsIdle } from "../src/ui/state.js";

const status = (s: string): Event => ({ type: "status", status: s }) as Event;
const delta = (id: string): Event =>
  ({
    type: "message_delta",
    messageId: id,
    delta: { type: "text", text: "x" },
  }) as Event;

describe("batchEndsIdle", () => {
  it("true when the only status event is idle", () => {
    expect(batchEndsIdle([delta("m1"), status("idle")])).toBe(true);
  });

  it("false when idle is followed by more work in the same batch", () => {
    expect(batchEndsIdle([status("idle"), delta("m1"), status("thinking")])).toBe(false);
  });

  it("true when work precedes the final idle marker", () => {
    expect(batchEndsIdle([status("thinking"), delta("m1"), status("idle")])).toBe(true);
  });

  it("false for a batch without any status event", () => {
    expect(batchEndsIdle([delta("m1"), delta("m2")])).toBe(false);
  });

  it("false for an empty batch", () => {
    expect(batchEndsIdle([])).toBe(false);
  });
});

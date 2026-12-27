import { describe, expect, it } from "vitest";
import { InboxState } from "../src/inboxState.js";

describe("session state ownership", () => {
  it("tracks pending steering through methods", () => {
    const state = new InboxState();
    expect(state.steeringCount()).toBe(0);
    expect(state.bumpSeq()).toBe(1);
  });
});

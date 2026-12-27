// Team-level steer broadcast: fan-out reaches exactly the members alive at
// push time, settled members stop receiving steers, and the lane drain moves
// queued items without storing anything locally.

import { describe, expect, it } from "vitest";
import { createTeamSteerBroadcast, drainTeamSteer } from "@codepilot/subagent/teamSteer.js";
import type { SubagentMailbox } from "@codepilot/subagent/subagentJobs.js";

function lane(): SubagentMailbox {
  return { items: [] };
}

describe("createTeamSteerBroadcast", () => {
  it("fans a steer out to every registered member mailbox", () => {
    const b = createTeamSteerBroadcast();
    const a = lane();
    const c = lane();
    b.addMember(a);
    b.addMember(c);
    b.mailbox.items.push({ source: "user", text: "course correction" });
    expect(a.items.map((i) => i.text)).toEqual(["course correction"]);
    expect(c.items.map((i) => i.text)).toEqual(["course correction"]);
    // The broadcast lane itself is a transport, not a transcript.
    expect(b.mailbox.items).toHaveLength(0);
  });

  it("members added later miss earlier steers; settled members stop receiving them", async () => {
    const b = createTeamSteerBroadcast();
    const early = lane();
    let settle!: () => void;
    const done = new Promise<void>((r) => {
      settle = r;
    });
    b.addMember(early, done as never);
    b.mailbox.items.push({ source: "user", text: "first" });

    const late = lane();
    b.addMember(late);
    b.mailbox.items.push({ source: "user", text: "second" });
    expect(early.items.map((i) => i.text)).toEqual(["first", "second"]);
    expect(late.items.map((i) => i.text)).toEqual(["second"]);

    settle();
    await done;
    await new Promise((r) => setTimeout(r, 1));
    b.mailbox.items.push({ source: "user", text: "third" });
    expect(early.items.map((i) => i.text)).toEqual(["first", "second"]);
    expect(late.items.map((i) => i.text)).toEqual(["second", "third"]);
  });

  it("drainTeamSteer moves queued lane items into the fan-out and empties the lane", () => {
    const b = createTeamSteerBroadcast();
    const member = lane();
    b.addMember(member);
    const fileLane = lane();
    fileLane.items.push({ source: "user", text: "one" }, { source: "user", text: "two" });
    expect(drainTeamSteer(fileLane, b)).toBe(2);
    expect(fileLane.items).toHaveLength(0);
    expect(member.items.map((i) => i.text)).toEqual(["one", "two"]);
    expect(drainTeamSteer(fileLane, b)).toBe(0);
  });
});

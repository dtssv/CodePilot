// drainTurnSteering acceptance: user steers persist as transcript messages
// (claim confirmed only after the emit succeeds); system notices stay
// contextual-only, durable ones tracked for acknowledgement.

import { describe, expect, it } from "vitest";
import { drainTurnSteering } from "@codepilot/agentloop/agent-run/drainTurnSteering.js";
import type { Event } from "@codepilot/contracts/events.js";

interface SteerItem {
  text: string;
  source?: string;
  durable?: boolean;
  id?: string;
  images?: string[];
  savedFiles?: string[];
}

function depsWith(items: SteerItem[], opts: { throwOnEmit?: boolean } = {}) {
  const confirmed: string[][] = [];
  const released: string[][] = [];
  const emitted: Event[] = [];
  const deps = {
    drainSteering: () => items,
    confirmSteeringConsumed: (ids: string[]) => confirmed.push(ids),
    releaseSteeringClaims: (ids: string[]) => released.push(ids),
  };
  let threw = false;
  const emit = async (e: Event) => {
    if (opts.throwOnEmit && !threw) {
      threw = true;
      throw new Error("disk full");
    }
    emitted.push(e);
  };
  return { deps, emit, emitted, confirmed, released };
}

describe("drainTurnSteering", () => {
  it("no drain channel means no steering at all", async () => {
    const emitted: Event[] = [];
    const r = await drainTurnSteering({}, async (e) => { emitted.push(e); });
    expect(r.notices).toEqual([]);
    expect(r.durableSystemNoticeIds).toEqual([]);
    expect(emitted).toEqual([]);
  });

  it("user steers persist as user messages and confirm their claim", async () => {
    const { deps, emit, emitted, confirmed, released } = depsWith([
      { text: "actually use bun", id: "inbox-1" },
    ]);
    const r = await drainTurnSteering(deps as never, emit);
    expect(emitted.length).toBe(1);
    const msg = emitted[0] as Extract<Event, { type: "message" }>;
    expect(msg.type).toBe("message");
    expect(msg.role).toBe("user");
    expect((msg as { steer?: boolean }).steer).toBe(true);
    expect(confirmed).toEqual([["inbox-1"]]);
    expect(released).toEqual([]);
    expect(r.notices).toEqual([]);
  });

  it("system notices stay out of the transcript; durable ones are tracked", async () => {
    const { deps, emit, emitted } = depsWith([
      { text: "runtime note", source: "system" },
      { text: "durable note", source: "system", durable: true, id: "sys-9" },
    ]);
    const r = await drainTurnSteering(deps as never, emit);
    expect(emitted).toEqual([]);
    expect(r.notices).toEqual(["runtime note", "durable note"]);
    expect(r.durableSystemNoticeIds).toEqual(["sys-9"]);
  });

  it("a failed emit releases the claim instead of confirming — no message loss", async () => {
    const { deps, emit, confirmed, released } = depsWith(
      [{ text: "will fail", id: "inbox-2" }],
      { throwOnEmit: true },
    );
    await expect(drainTurnSteering(deps as never, emit)).rejects.toThrow("disk full");
    expect(confirmed).toEqual([]);
    expect(released).toEqual([["inbox-2"]]);
  });
});

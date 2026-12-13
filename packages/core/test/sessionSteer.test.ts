import { describe, expect, it } from "vitest";

import { steer, type SteerHost } from "../src/session/session-steer.js";

function host(): { host: SteerHost; persisted: () => number } {
  let persisted = 0;
  const h = {
    turns: {
      isBusy: () => true,
      prompt: async () => undefined,
    },
    disposed: false,
    drainingFollowUps: false,
    steeringQueue: [],
    steerController: null,
    followUpQueue: [],
    notify: () => undefined,
    persistInbox: () => {
      persisted += 1;
    },
  } as unknown as SteerHost;
  return { host: h, persisted: () => persisted };
}

describe("steer acknowledgement", () => {
  it("returns steered and queues the message", () => {
    const { host: h, persisted } = host();
    expect(steer(h, "use the other file")).toBe("steered");
    expect(h.steeringQueue).toHaveLength(1);
    expect(h.steeringQueue[0]).toMatchObject({
      source: "user",
      text: "use the other file",
      delivery: "steer",
    });
    expect(typeof h.steeringQueue[0]?.id).toBe("string");
    expect(persisted()).toBe(1);
  });

  it("rejects whitespace-only text without queueing", () => {
    const { host: h, persisted } = host();
    expect(steer(h, "   ")).toBe("rejected");
    expect(h.steeringQueue).toEqual([]);
    expect(persisted()).toBe(0);
  });
});

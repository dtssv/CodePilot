import { describe, expect, it } from "vitest";

import { steer, type SteerHost } from "../src/session/session-steer.js";

function host(): { host: SteerHost; persisted: () => number } {
  let persisted = 0;
  const h = {
    disposed: false,
    drainingFollowUps: false,
    steeringQueue: [],
    steerController: null,
    followUpQueue: [],
    isBusy: () => true,
    prompt: async () => undefined,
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
    expect(h.steeringQueue).toEqual([
      { source: "user", text: "use the other file", delivery: "steer" },
    ]);
    expect(persisted()).toBe(1);
  });

  it("rejects whitespace-only text without queueing", () => {
    const { host: h, persisted } = host();
    expect(steer(h, "   ")).toBe("rejected");
    expect(h.steeringQueue).toEqual([]);
    expect(persisted()).toBe(0);
  });
});

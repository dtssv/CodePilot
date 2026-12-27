import { describe, expect, it } from "vitest";

import { InboxState } from "@codepilot/session/inboxState.js";
import { steer, type SteerHost } from "@codepilot/session/sessionSteer.js";

function host(): { host: SteerHost; persisted: () => number } {
  let persisted = 0;
  const h = {
    turns: {
      isBusy: () => true,
      prompt: async () => undefined,
    },
    disposed: false,
    lastTurnAborted: false,
    wakeAfterCancel: false,
    setWakeAfterCancel: () => undefined,
    inbox: new InboxState(),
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
    expect(h.inbox.listSteering()).toHaveLength(1);
    expect(h.inbox.listSteering()[0]).toMatchObject({
      source: "user",
      text: "use the other file",
      delivery: "steer",
    });
    expect(typeof h.inbox.listSteering()[0]?.id).toBe("string");
    expect(persisted()).toBe(1);
  });

  it("rejects whitespace-only text without queueing", () => {
    const { host: h, persisted } = host();
    expect(steer(h, "   ")).toBe("rejected");
    expect(h.inbox.listSteering()).toEqual([]);
    expect(persisted()).toBe(0);
  });
});

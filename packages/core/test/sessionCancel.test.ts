import type { Event } from "@codepilot/contracts/events.js";
import { describe, expect, it } from "vitest";
import { type CancelHost, sessionCancelImpl, sessionWaitUntilIdleImpl } from "../src/session/session-cancel.js";

function makeHost(overrides: Partial<CancelHost> = {}): CancelHost {
  const listeners = new Set<(e: Event) => void>();
  return {
    disposed: false,
    cancelController: null,
    cancelEpoch: 0,
    events: [],
    followUpQueue: [],
    persistEvent: async () => undefined,
    notify(e) {
      for (const listener of listeners) listener(e);
    },
    turns: { isBusy: () => false },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ...overrides,
  };
}

describe("session cancellation cluster", () => {
  it("aborts the active controller instead of appending a synthetic idle", () => {
    const controller = new AbortController();
    const host = makeHost({ cancelController: controller });
    sessionCancelImpl(host);
    expect(host.cancelEpoch).toBe(1);
    expect(controller.signal.aborted).toBe(true);
    expect(host.events).toHaveLength(0);
  });

  it("emits a definitive idle when no run is active", async () => {
    const persisted: Event[] = [];
    const host = makeHost({ persistEvent: async (e) => { persisted.push(e); } });
    sessionCancelImpl(host);
    expect(host.events[0]).toEqual({ type: "status", status: "idle" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(persisted).toHaveLength(1);
  });

  it("does not emit the fallback idle while disposed", () => {
    const host = makeHost({ disposed: true });
    sessionCancelImpl(host);
    expect(host.events).toHaveLength(0);
  });

  it("waits for a status transition before resolving idle", async () => {
    let busy = true;
    const host = makeHost({
      turns: { isBusy: () => busy },
      followUpQueue: ["queued"],
    });
    const waiting = sessionWaitUntilIdleImpl(host);
    let settled = false;
    void waiting.then(() => { settled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    busy = false;
    host.followUpQueue.length = 0;
    host.notify({ type: "status", status: "idle" });
    await waiting;
    expect(settled).toBe(true);
  });
});

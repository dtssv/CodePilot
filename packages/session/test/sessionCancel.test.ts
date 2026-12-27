import type { Event } from "@codepilot/contracts/events.js";
import { describe, expect, it } from "vitest";
import { type CancelHost, sessionCancelImpl, sessionWaitUntilIdleImpl } from "../src/sessionCancel.js";

function makeHost(overrides: Partial<CancelHost> = {}): CancelHost {
  const listeners = new Set<(e: Event) => void>();
  const host = {
    id: "sess_cancel",
    cwd: "/tmp",
    disposed: false,
    cancelController: null,
    cancelEpoch: 0,
    events: [] as Event[],
    noticePersistWarned: false,
    inbox: { followUpCount: () => 0 },
    persistEvent: async () => undefined,
    notify(e: Event) {
      for (const listener of listeners) listener(e);
    },
    turns: { isBusy: () => false },
    subscribe(listener: (e: Event) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setCancelEpoch(value: number) {
      host.cancelEpoch = value;
    },
    appendEvent(event: Event) {
      host.events.push(event);
    },
    setNoticePersistWarned(value: boolean) {
      host.noticePersistWarned = value;
    },
    ...overrides,
  };
  return host as unknown as CancelHost;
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
    const host = makeHost({
      persistEvent: async (e) => {
        persisted.push(e);
      },
    });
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
    let queued = 1;
    const host = makeHost({
      turns: { isBusy: () => busy },
      inbox: { followUpCount: () => queued },
    });
    const waiting = sessionWaitUntilIdleImpl(host);
    let settled = false;
    void waiting.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    busy = false;
    queued = 0;
    host.notify({ type: "status", status: "idle" });
    await waiting;
    expect(settled).toBe(true);
  });
});

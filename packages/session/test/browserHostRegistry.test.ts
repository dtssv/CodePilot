import { beforeEach, describe, expect, test } from "vitest";
import {
  browserHostChannel,
  dispatchBrowserHostEvent,
  registerBrowserHost,
  resetBrowserHostRegistry,
  unregisterBrowserHost,
} from "../src/browserHostRegistry.js";

describe("browserHostRegistry", () => {
  beforeEach(() => {
    resetBrowserHostRegistry();
  });

  test("registering a host exposes a channel for the session", () => {
    const sends: unknown[] = [];
    registerBrowserHost("s1", "a1", async (command) => {
      sends.push(command);
      return null;
    });
    const channel = browserHostChannel("s1");
    expect(channel).toBeTruthy();
    void channel!.send({ kind: "openTab", tabId: "t1" });
    expect(sends.length).toBe(1);
  });

  test("unknown sessions expose no channel", () => {
    expect(browserHostChannel("missing")).toBeUndefined();
  });

  test("events dispatch to channel listeners", () => {
    registerBrowserHost("s1", "a1", async () => null);
    const events: unknown[] = [];
    browserHostChannel("s1")!.onEvent((event) => events.push(event));
    const ok = dispatchBrowserHostEvent("s1", "a1", {
      kind: "navigated",
      tabId: "t1",
      url: "http://x/",
    });
    expect(ok).toBe(true);
    expect(events).toEqual([{ kind: "navigated", tabId: "t1", url: "http://x/" }]);
  });

  test("events with a stale attachment id are refused", () => {
    registerBrowserHost("s1", "a1", async () => null);
    expect(dispatchBrowserHostEvent("s1", "stale", { kind: "detached" })).toBe(false);
  });

  test("unregister fires detached exactly once to listeners", () => {
    registerBrowserHost("s1", "a1", async () => null);
    const events: unknown[] = [];
    browserHostChannel("s1")!.onEvent((event) => events.push(event));
    unregisterBrowserHost("s1", "a1");
    expect(events).toEqual([{ kind: "detached" }]);
    expect(browserHostChannel("s1")).toBeUndefined();
    // a second unregister with the same id is a no-op (no double detach)
    unregisterBrowserHost("s1", "a1");
    expect(events.length).toBe(1);
  });

  test("unregister with a stale attachment id does not kill the live attachment", () => {
    registerBrowserHost("s1", "a1", async () => null);
    unregisterBrowserHost("s1", "stale");
    expect(browserHostChannel("s1")).toBeTruthy();
  });

  test("re-registering replaces the attachment and detaches the old channel", () => {
    registerBrowserHost("s1", "a1", async () => null);
    const oldEvents: unknown[] = [];
    browserHostChannel("s1")!.onEvent((event) => oldEvents.push(event));
    registerBrowserHost("s1", "a2", async () => null);
    expect(oldEvents).toEqual([{ kind: "detached" }]);
    // events route to the new attachment only
    expect(dispatchBrowserHostEvent("s1", "a1", { kind: "detached" })).toBe(false);
    expect(
      dispatchBrowserHostEvent("s1", "a2", {
        kind: "navigated",
        tabId: "t",
        url: "u",
      }),
    ).toBe(true);
  });
});

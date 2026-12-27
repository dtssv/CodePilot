import { beforeEach, describe, expect, test } from "vitest";
import { handleBrowserHostAttach, handleBrowserHostEvent, teardownBrowserHosts } from "../src/server/handlers/browserHost.js";
import { browserHostChannel, resetBrowserHostRegistry } from "@codepilot/core";

function fakeCtx(overrides?: { sessions?: string[]; remoteGrant?: boolean; requests?: Array<{ method: string; params: unknown }> }) {
  const requests: Array<{ method: string; params: unknown }> = overrides?.requests ?? [];
  const sessions = new Map((overrides?.sessions ?? ["s1"]).map((id) => [id, { id }]));
  const ctx = {
    initialized: true,
    sessions,
    remoteGrant: overrides?.remoteGrant ? {} : undefined,
    peer: {
      request: async (method: string, params: unknown) => {
        requests.push({ method, params });
        return null;
      },
      notify: async () => {},
    },
  };
  return { ctx: ctx as never, requests };
}

describe("browserHost handlers", () => {
  beforeEach(() => {
    resetBrowserHostRegistry();
  });

  test("attach registers a live channel whose commands reverse-request down the same connection", async () => {
    const { ctx, requests } = fakeCtx();
    handleBrowserHostAttach(ctx, {
      sessionId: "s1",
      surface: "desktop",
      attachmentId: "a1",
    });
    const channel = browserHostChannel("s1");
    expect(channel).toBeTruthy();
    await channel!.send({ kind: "openTab", tabId: "t1" });
    expect(requests).toEqual([
      {
        method: "browserHost/command",
        params: {
          sessionId: "s1",
          attachmentId: "a1",
          command: { kind: "openTab", tabId: "t1" },
        },
      },
    ]);
  });

  test("attach rejects non-desktop surfaces", () => {
    const { ctx } = fakeCtx();
    expect(() =>
      handleBrowserHostAttach(ctx, {
        sessionId: "s1",
        surface: "web",
        attachmentId: "a1",
      }),
    ).toThrow(/desktop/);
    expect(browserHostChannel("s1")).toBeUndefined();
  });

  test("attach rejects sessions the connection does not hold", () => {
    const { ctx } = fakeCtx({ sessions: ["other"] });
    expect(() =>
      handleBrowserHostAttach(ctx, {
        sessionId: "s1",
        surface: "desktop",
        attachmentId: "a1",
      }),
    ).toThrow(/unknown session/);
    expect(browserHostChannel("s1")).toBeUndefined();
  });

  test("remote-control connections may not attach", () => {
    const { ctx } = fakeCtx({ remoteGrant: true });
    expect(() =>
      handleBrowserHostAttach(ctx, {
        sessionId: "s1",
        surface: "desktop",
        attachmentId: "a1",
      }),
    ).toThrow(/remote/);
    expect(browserHostChannel("s1")).toBeUndefined();
  });

  test("host events route into channel listeners", () => {
    const { ctx } = fakeCtx();
    handleBrowserHostAttach(ctx, {
      sessionId: "s1",
      surface: "desktop",
      attachmentId: "a1",
    });
    const events: unknown[] = [];
    browserHostChannel("s1")!.onEvent((event) => events.push(event));
    handleBrowserHostEvent(ctx, {
      sessionId: "s1",
      attachmentId: "a1",
      event: { kind: "navigated", tabId: "t1", url: "http://x/" },
    });
    expect(events).toEqual([{ kind: "navigated", tabId: "t1", url: "http://x/" }]);
  });

  test("stale-attachment events are dropped silently", () => {
    const { ctx } = fakeCtx();
    handleBrowserHostAttach(ctx, {
      sessionId: "s1",
      surface: "desktop",
      attachmentId: "a1",
    });
    const events: unknown[] = [];
    browserHostChannel("s1")!.onEvent((event) => events.push(event));
    handleBrowserHostEvent(ctx, {
      sessionId: "s1",
      attachmentId: "stale",
      event: { kind: "navigated", tabId: "t", url: "u" },
    });
    expect(events).toEqual([]);
  });

  test("teardown detaches exactly the attachments this connection owned", () => {
    const { ctx } = fakeCtx();
    const { ctx: other } = fakeCtx({ sessions: ["s2"] });
    handleBrowserHostAttach(ctx, {
      sessionId: "s1",
      surface: "desktop",
      attachmentId: "a1",
    });
    handleBrowserHostAttach(other, {
      sessionId: "s2",
      surface: "desktop",
      attachmentId: "a2",
    });
    teardownBrowserHosts(ctx);
    expect(browserHostChannel("s1")).toBeUndefined();
    expect(browserHostChannel("s2")).toBeTruthy();
    teardownBrowserHosts(other);
    expect(browserHostChannel("s2")).toBeUndefined();
  });

  test("teardown after re-attach never kills the newer attachment", () => {
    const { ctx } = fakeCtx();
    const { ctx: newer } = fakeCtx();
    handleBrowserHostAttach(ctx, {
      sessionId: "s1",
      surface: "desktop",
      attachmentId: "a1",
    });
    handleBrowserHostAttach(newer, {
      sessionId: "s1",
      surface: "desktop",
      attachmentId: "a2",
    });
    // the old connection closes late — its stale a1 must not kill a2
    teardownBrowserHosts(ctx);
    expect(browserHostChannel("s1")).toBeTruthy();
    teardownBrowserHosts(newer);
    expect(browserHostChannel("s1")).toBeUndefined();
  });
});

import { beforeEach, describe, expect, test } from "vitest";
import {
  attachBrowserHost,
  browserHostAgentActive,
  executeBrowserHostCommand,
  onBrowserHostAgentActive,
  resetBrowserHostAttachments,
} from "../src/browser/hostClient.js";
import type { WebviewLike } from "../src/browser/host.js";

function fakeWebview(): WebviewLike {
  return {
    src: "about:blank",
    executeJavaScript: async () => null,
    sendInputEvent: () => {},
    capturePage: async () => ({ toPNG: () => new Uint8Array([1]) }),
    addEventListener: () => {},
    remove: () => {},
  };
}

function fakeTransport() {
  const requests: Array<{ method: string; params: unknown }> = [];
  const notifications: Array<{ method: string; params: unknown }> = [];
  return {
    requests,
    notifications,
    transport: {
      request: async (method: string, params: unknown) => {
        requests.push({ method, params });
        return {};
      },
      notify: (method: string, params: unknown) => {
        notifications.push({ method, params });
      },
    },
  };
}

describe("browser host client wiring", () => {
  beforeEach(() => {
    resetBrowserHostAttachments();
  });

  test("attach handshakes with the daemon as a desktop surface", async () => {
    const { transport, requests } = fakeTransport();
    const attachment = await attachBrowserHost(transport, "s1", fakeWebview);
    expect(requests.length).toBe(1);
    expect(requests[0]!.method).toBe("browserHost/attach");
    const params = requests[0]!.params as {
      sessionId: string;
      surface: string;
      attachmentId: string;
    };
    expect(params.sessionId).toBe("s1");
    expect(params.surface).toBe("desktop");
    expect(params.attachmentId).toBe(attachment.attachmentId);
  });

  test("reverse commands route to the owning host executor", async () => {
    const { transport } = fakeTransport();
    const attachment = await attachBrowserHost(transport, "s1", fakeWebview);
    const result = await executeBrowserHostCommand({
      attachmentId: attachment.attachmentId,
      command: { kind: "openTab", tabId: "t1", url: "http://x/" },
    });
    expect(result).toMatchObject({ url: "http://x/" });
    expect(attachment.host.tabs()).toEqual(["t1"]);
  });

  test("multiple sessions keep independent host attachments", async () => {
    const { transport } = fakeTransport();
    const first = await attachBrowserHost(transport, "s1", fakeWebview);
    const second = await attachBrowserHost(transport, "s2", fakeWebview);
    await executeBrowserHostCommand({ attachmentId: first.attachmentId, command: { kind: "openTab", tabId: "t1", url: "http://one/" } });
    await executeBrowserHostCommand({ attachmentId: second.attachmentId, command: { kind: "openTab", tabId: "t2", url: "http://two/" } });
    expect(first.host.tabs()).toEqual(["t1"]);
    expect(second.host.tabs()).toEqual(["t2"]);
  });

  test("commands for unknown attachments reject loudly", async () => {
    await expect(
      executeBrowserHostCommand({
        attachmentId: "missing",
        command: { kind: "openTab", tabId: "t" },
      }),
    ).rejects.toThrow(/unknown browser host attachment/);
  });

  test("detaching unregisters the attachment", async () => {
    const { transport } = fakeTransport();
    const attachment = await attachBrowserHost(transport, "s1", fakeWebview);
    attachment.detach();
    await expect(
      executeBrowserHostCommand({
        attachmentId: attachment.attachmentId,
        command: { kind: "openTab", tabId: "t" },
      }),
    ).rejects.toThrow(/unknown browser host attachment/);
  });

  test("events pushed by the host executor reach the transport as browserHost/event notifications", async () => {
    const { transport, notifications } = fakeTransport();
    const attachment = await attachBrowserHost(transport, "s1", fakeWebview);
    await executeBrowserHostCommand({
      attachmentId: attachment.attachmentId,
      command: { kind: "closeBackend" },
    });
    const events = notifications.filter((n) => n.method === "browserHost/event");
    expect(events.length).toBeGreaterThan(0);
    const params = events[0]!.params as {
      sessionId: string;
      attachmentId: string;
      event: { kind: string };
    };
    expect(params.sessionId).toBe("s1");
    expect(params.attachmentId).toBe(attachment.attachmentId);
    expect(params.event.kind).toBe("detached");
  });
});

describe("agent-active signal", () => {
  beforeEach(() => {
    resetBrowserHostAttachments();
  });

  test("a listener fires when the first command arrives and stops after closeBackend", async () => {
    const { transport } = fakeTransport();
    const attachment = await attachBrowserHost(transport, "s1", fakeWebview);
    const states: Array<[string, boolean]> = [];
    const off = onBrowserHostAgentActive((sessionId, active) => states.push([sessionId, active]));
    await executeBrowserHostCommand({
      attachmentId: attachment.attachmentId,
      command: { kind: "openTab", tabId: "t1", url: "http://x/" },
    });
    expect(browserHostAgentActive("s1")).toBe(true);
    await executeBrowserHostCommand({
      attachmentId: attachment.attachmentId,
      command: { kind: "closeBackend" },
    });
    expect(browserHostAgentActive("s1")).toBe(false);
    off();
    expect(states).toEqual([
      ["s1", true],
      ["s1", false],
    ]);
  });

  test("detach also ends the active state for that session only", async () => {
    const { transport } = fakeTransport();
    const first = await attachBrowserHost(transport, "s1", fakeWebview);
    const second = await attachBrowserHost(transport, "s2", fakeWebview);
    const states: Array<[string, boolean]> = [];
    const off = onBrowserHostAgentActive((sessionId, active) => states.push([sessionId, active]));
    await executeBrowserHostCommand({ attachmentId: first.attachmentId, command: { kind: "openTab", tabId: "t1", url: "http://x/" } });
    await executeBrowserHostCommand({ attachmentId: second.attachmentId, command: { kind: "openTab", tabId: "t2", url: "http://y/" } });
    first.detach();
    expect(browserHostAgentActive("s1")).toBe(false);
    expect(browserHostAgentActive("s2")).toBe(true);
    second.detach();
    off();
    expect(states).toEqual([
      ["s1", true],
      ["s2", true],
      ["s1", false],
      ["s2", false],
    ]);
  });
});

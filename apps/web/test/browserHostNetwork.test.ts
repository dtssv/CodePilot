import { describe, expect, test } from "vitest";
import { createBrowserHost, type WebviewLike, type BrowserHostDeps, type CdpBridge } from "../src/browser/host.js";

function fakeWebview(id: number): WebviewLike & { fire(type: string, detail?: unknown): void } {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  return {
    src: "about:blank",
    executeJavaScript: async () => null,
    sendInputEvent: () => {},
    capturePage: async () => ({ toPNG: () => new Uint8Array([1]) }),
    addEventListener: (type: string, handler: (...args: unknown[]) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(handler);
      listeners.set(type, list);
    },
    remove: () => {},
    getWebContentsId: () => id,
    fire(type: string, detail?: unknown) {
      for (const handler of listeners.get(type) ?? []) handler(detail);
    },
  };
}

function fakeBridge(): CdpBridge & {
  commands: Array<{ id: number; method: string }>;
  emit(id: number, method: string, params: unknown): void;
} {
  const handlers: Array<(id: number, method: string, params: unknown) => void> = [];
  const commands: Array<{ id: number; method: string }> = [];
  return {
    commands,
    attach: async () => true,
    command: async (id, method) => {
      commands.push({ id, method });
      return {};
    },
    onEvent: (handler) => {
      handlers.push(handler);
    },
    emit(id, method, params) {
      for (const h of handlers) h(id, method, params);
    },
  };
}

describe("host executor network capture via CDP bridge", () => {
  test("finished requests are emitted as redacted summaries", async () => {
    const events: unknown[] = [];
    const bridge = fakeBridge();
    const view = fakeWebview(42);
    const deps: BrowserHostDeps = {
      pushEvent: (e) => events.push(e),
      webviewFactory: () => view,
      cdpBridge: bridge,
    };
    const host = createBrowserHost(deps);
    const opened = (await host.execute({
      kind: "openTab",
      tabId: "t1",
      url: "http://x/",
    })) as { url: string };
    expect(opened.url).toBe("http://x/");
    view.fire("dom-ready");
    await new Promise((r) => setTimeout(r, 0));
    expect(bridge.commands).toContainEqual({
      id: 42,
      method: "Network.enable",
    });

    bridge.emit(42, "Network.requestWillBeSent", {
      requestId: "r1",
      request: { url: "http://x/api?token=seekrit", method: "POST" },
      type: "Fetch",
      timestamp: 100,
    });
    bridge.emit(42, "Network.responseReceived", {
      requestId: "r1",
      response: { status: 200 },
      timestamp: 100.4,
    });
    bridge.emit(42, "Network.loadingFinished", {
      requestId: "r1",
      timestamp: 100.5,
    });

    const networkEvents = events.filter((e) => (e as { kind?: string }).kind === "network");
    expect(networkEvents.length).toBe(1);
    const entry = (networkEvents[0] as { entry: Record<string, unknown> }).entry;
    expect(entry.method).toBe("POST");
    expect(entry.status).toBe(200);
    expect(entry.url).not.toContain("seekrit");
    expect(entry.url).toContain("token=•");
  });

  test("failed requests carry the failure text", async () => {
    const events: unknown[] = [];
    const bridge = fakeBridge();
    const view = fakeWebview(7);
    const host = createBrowserHost({
      pushEvent: (e) => events.push(e),
      webviewFactory: () => view,
      cdpBridge: bridge,
    });
    await host.execute({ kind: "openTab", tabId: "t1", url: "http://x/" });
    view.fire("dom-ready");
    await new Promise((r) => setTimeout(r, 0));
    bridge.emit(7, "Network.requestWillBeSent", {
      requestId: "r9",
      request: { url: "http://x/dead", method: "GET" },
      type: "XHR",
      timestamp: 50,
    });
    bridge.emit(7, "Network.loadingFailed", {
      requestId: "r9",
      errorText: "net::ERR_ABORTED",
      timestamp: 50.2,
    });
    const networkEvents = events.filter((e) => (e as { kind?: string }).kind === "network");
    expect(networkEvents.length).toBe(1);
    expect((networkEvents[0] as { entry: { failure?: string } }).entry.failure).toBe("net::ERR_ABORTED");
  });

  test("no bridge — no capture, no crash (plain-browser honesty)", async () => {
    const events: unknown[] = [];
    const view = fakeWebview(1);
    const host = createBrowserHost({
      pushEvent: (e) => events.push(e),
      webviewFactory: () => view,
    });
    const result = (await host.execute({
      kind: "openTab",
      tabId: "t1",
      url: "http://x/",
    })) as { url: string };
    expect(result.url).toBe("http://x/");
  });
});

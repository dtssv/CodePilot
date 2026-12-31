import { describe, expect, test } from "vitest";
import { createBrowserHost, type WebviewLike, type BrowserHostDeps } from "../src/browser/host.js";

/** Fake webview: records input events, scripts evaluate responses, and lets
 * the test drive navigation/lifecycle DOM events the way Chromium would. */
class FakeWebview implements WebviewLike {
  src = "about:blank";
  style = { display: "" };
  readonly inputEvents: Array<Record<string, unknown>> = [];
  readonly evaluatelog: string[] = [];
  evaluateResponse: unknown = null;
  private listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  destroyed = false;

  async executeJavaScript(source: string): Promise<unknown> {
    this.evaluatelog.push(source);
    return this.evaluateResponse;
  }

  sendInputEvent(event: Record<string, unknown>): void {
    this.inputEvents.push(event);
  }

  async capturePage(): Promise<{ toPNG(): Uint8Array }> {
    return { toPNG: () => new Uint8Array([0x89, 0x50, 1, 2, 3]) };
  }

  addEventListener(type: string, handler: (...args: unknown[]) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  remove(): void {
    this.destroyed = true;
  }

  fire(type: string, detail?: unknown): void {
    for (const handler of this.listeners.get(type) ?? []) handler(detail);
  }
}

function makeHost() {
  const events: unknown[] = [];
  const webviews: FakeWebview[] = [];
  const deps: BrowserHostDeps = {
    pushEvent: (event) => {
      events.push(event);
    },
    webviewFactory: () => {
      const view = new FakeWebview();
      webviews.push(view);
      return view;
    },
  };
  return { host: createBrowserHost(deps), events, webviews };
}

function fakeWebviewWithEvents(listeners: Map<string, Array<(event?: unknown) => void>>) {
  return {
    src: "about:blank",
    executeJavaScript: async () => null,
    sendInputEvent: () => {},
    capturePage: async () => ({ toPNG: () => new Uint8Array([1]) }),
    addEventListener: (type: string, handler: (event?: unknown) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(handler);
      listeners.set(type, list);
    },
    remove: () => {},
  };
}

describe("browser host executor", () => {
  test("openTab creates a webview, points it at the url, and answers state", async () => {
    const { host, webviews } = makeHost();
    const result = (await host.execute({
      kind: "openTab",
      tabId: "tab_a",
      url: "http://fixture/",
    })) as {
      url: string;
    };
    expect(webviews.length).toBe(1);
    expect(webviews[0]!.src).toBe("http://fixture/");
    expect(result.url).toBeTruthy();
  });

  test("only the active tab's webview is visible; acting on a tab brings it forward", async () => {
    const { host, webviews } = makeHost();
    await host.execute({ kind: "openTab", tabId: "tab_a", url: "http://a/", active: true });
    await host.execute({ kind: "openTab", tabId: "tab_b", url: "http://b/", active: false });
    expect(webviews.map((v) => v.style.display)).toEqual(["flex", "none"]);

    await host.execute({ kind: "openTab", tabId: "tab_c", url: "http://c/", active: true });
    expect(webviews.map((v) => v.style.display)).toEqual(["none", "none", "flex"]);

    await host.execute({ kind: "evaluate", tabId: "tab_a", source: "1" });
    expect(webviews.map((v) => v.style.display)).toEqual(["flex", "none", "none"]);

    await host.execute({ kind: "closeTab", tabId: "tab_a" });
    expect(webviews.map((v) => v.style.display)).toEqual(["none", "none", "flex"]);
  });

  test("evaluate forwards source to the owning tab's webview", async () => {
    const { host, webviews } = makeHost();
    await host.execute({
      kind: "openTab",
      tabId: "tab_a",
      url: "http://fixture/",
    });
    webviews[0]!.evaluateResponse = 42;
    const result = await host.execute({
      kind: "evaluate",
      tabId: "tab_a",
      source: "1+1",
    });
    expect(webviews[0]!.evaluatelog).toContain("1+1");
    expect(result).toBe(42);
  });

  test("evaluate on an unknown tab throws rather than touching another tab", async () => {
    const { host } = makeHost();
    await expect(host.execute({ kind: "evaluate", tabId: "tab_missing", source: "1" })).rejects.toThrow(/unknown/);
  });

  test("click dispatches real input events at the given coordinates", async () => {
    const { host, webviews } = makeHost();
    await host.execute({
      kind: "openTab",
      tabId: "tab_a",
      url: "http://fixture/",
    });
    await host.execute({ kind: "click", tabId: "tab_a", x: 25, y: 30 });
    const events = webviews[0]!.inputEvents;
    const down = events.find((e) => e.type === "mouseDown");
    const up = events.find((e) => e.type === "mouseUp");
    expect(down).toMatchObject({ x: 25, y: 30, button: "left" });
    expect(up).toMatchObject({ x: 25, y: 30, button: "left" });
  });

  test("key commands map named keys to keyDown/keyUp pairs", async () => {
    const { host, webviews } = makeHost();
    await host.execute({
      kind: "openTab",
      tabId: "tab_a",
      url: "http://fixture/",
    });
    await host.execute({ kind: "key", tabId: "tab_a", key: "Enter" });
    const events = webviews[0]!.inputEvents;
    expect(events.some((e) => e.type === "keyDown" && e.keyCode === "Enter")).toBe(true);
    expect(events.some((e) => e.type === "keyUp" && e.keyCode === "Enter")).toBe(true);
  });

  test("single-character keys go out as char events", async () => {
    const { host, webviews } = makeHost();
    await host.execute({
      kind: "openTab",
      tabId: "tab_a",
      url: "http://fixture/",
    });
    await host.execute({ kind: "key", tabId: "tab_a", key: "a" });
    const events = webviews[0]!.inputEvents;
    expect(events.some((e) => e.type === "char" && e.keyCode === "a")).toBe(true);
  });

  test("wheel commands become mouseWheel input events", async () => {
    const { host, webviews } = makeHost();
    await host.execute({
      kind: "openTab",
      tabId: "tab_a",
      url: "http://fixture/",
    });
    await host.execute({
      kind: "wheel",
      tabId: "tab_a",
      deltaX: 0,
      deltaY: 240,
    });
    const wheel = webviews[0]!.inputEvents.find((e) => e.type === "mouseWheel");
    expect(wheel).toMatchObject({ deltaX: 0, deltaY: 240 });
  });

  test("capture returns base64 png with dimensions", async () => {
    const { host } = makeHost();
    await host.execute({
      kind: "openTab",
      tabId: "tab_a",
      url: "http://fixture/",
    });
    const result = (await host.execute({
      kind: "capture",
      tabId: "tab_a",
    })) as { pngBase64: string };
    const bytes = Buffer.from(result.pngBase64, "base64");
    expect(bytes[0]).toBe(0x89);
    expect(bytes.length).toBe(5);
  });

  test("real webview capture delegates to the main-process bridge instead of calling toPNG in the sandbox", async () => {
    const events: unknown[] = [];
    const seen: number[] = [];
    const view = {
      ...fakeWebviewWithEvents(new Map()),
      getWebContentsId: () => 42,
      capturePage: async () => {
        throw new Error("renderer-side NativeImage.toPNG() must not be called");
      },
    };
    const host = createBrowserHost({
      pushEvent: (event) => {
        events.push(event);
      },
      webviewFactory: () => view,
      captureBridge: {
        capturePage: async (id) => {
          seen.push(id);
          return { pngBase64: Buffer.from([0x89, 0x50, 7]).toString("base64"), width: 800, height: 600 };
        },
      },
    });
    await host.execute({ kind: "openTab", tabId: "tab_real", url: "http://fixture/" });
    const result = (await host.execute({ kind: "capture", tabId: "tab_real" })) as { pngBase64: string; width: number };
    expect(seen).toEqual([42]);
    expect(result.width).toBe(800);
    expect(Buffer.from(result.pngBase64, "base64")).toEqual(Buffer.from([0x89, 0x50, 7]));
  });

  test("webview navigation events are pushed upstream as generation signals", async () => {
    const { host, events, webviews } = makeHost();
    await host.execute({
      kind: "openTab",
      tabId: "tab_a",
      url: "http://fixture/",
    });
    webviews[0]!.fire("did-navigate", { url: "http://fixture/next" });
    const nav = events.find((e) => (e as { kind: string }).kind === "navigated") as {
      tabId: string;
      url: string;
    };
    expect(nav.tabId).toBe("tab_a");
    expect(nav.url).toBe("http://fixture/next");
  });

  test("closeTab removes the webview and later commands on it fail", async () => {
    const { host, webviews } = makeHost();
    await host.execute({
      kind: "openTab",
      tabId: "tab_a",
      url: "http://fixture/",
    });
    await host.execute({ kind: "closeTab", tabId: "tab_a" });
    expect(webviews[0]!.destroyed).toBe(true);
    await expect(host.execute({ kind: "evaluate", tabId: "tab_a", source: "1" })).rejects.toThrow();
  });

  test("closeBackend tears down every webview and pushes detach", async () => {
    const { host, events, webviews } = makeHost();
    await host.execute({
      kind: "openTab",
      tabId: "tab_a",
      url: "http://fixture/",
    });
    await host.execute({
      kind: "openTab",
      tabId: "tab_b",
      url: "http://fixture/2",
    });
    await host.execute({ kind: "closeBackend" });
    expect(webviews.every((w) => w.destroyed)).toBe(true);
    expect(events.some((e) => (e as { kind: string }).kind === "detached")).toBe(true);
  });
});

describe("console capture", () => {
  test("webview console-message events become host console events", async () => {
    const listeners = new Map<string, Array<(event?: unknown) => void>>();
    const view = fakeWebviewWithEvents(listeners);
    const events: unknown[] = [];
    const host = createBrowserHost({
      pushEvent: (e) => events.push(e),
      webviewFactory: () => view,
    });
    await host.execute({ kind: "openTab", tabId: "t1", url: "http://x/" });
    for (const handler of listeners.get("console-message") ?? []) {
      handler({ level: 2, message: "page-warns" });
    }
    expect(events).toContainEqual({
      kind: "console",
      tabId: "t1",
      level: "warning",
      text: "page-warns",
    });
  });

  test("uncaught exceptions map to error-level pageerror events", async () => {
    const listeners = new Map<string, Array<(event?: unknown) => void>>();
    const view = fakeWebviewWithEvents(listeners);
    const events: unknown[] = [];
    const host = createBrowserHost({
      pushEvent: (e) => events.push(e),
      webviewFactory: () => view,
    });
    await host.execute({ kind: "openTab", tabId: "t1", url: "http://x/" });
    for (const handler of listeners.get("console-message") ?? []) {
      handler({ level: 3, message: "Uncaught TypeError: boom" });
    }
    expect(events).toContainEqual({
      kind: "console",
      tabId: "t1",
      level: "error",
      text: "Uncaught TypeError: boom",
      error: true,
    });
  });
});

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

function fakeBridge(): CdpBridge {
  return {
    attach: async () => true,
    command: async () => ({}),
    onEvent: () => {},
  };
}

describe("host executor download capture wiring", () => {
  test("configureDownloads forwards the controlled dir to the desktop download bridge", async () => {
    const events: unknown[] = [];
    const configured: string[] = [];
    const view = fakeWebview(42);
    const deps: BrowserHostDeps = {
      pushEvent: (e) => events.push(e),
      webviewFactory: () => view,
      cdpBridge: fakeBridge(),
      downloadBridge: {
        configure: async (dir) => {
          configured.push(dir);
          return true;
        },
        onEvent: () => {},
      },
    };
    const host = createBrowserHost(deps);
    await host.execute({ kind: "configureDownloads", dir: "/tmp/cp-dl-test" });
    expect(configured).toEqual(["/tmp/cp-dl-test"]);
  });

  test("main-process download events are demuxed to the owning tab and pushed upstream", async () => {
    const events: unknown[] = [];
    let downloadHandler: ((wcId: number, entry: unknown) => void) | undefined;
    const view = fakeWebview(42);
    const deps: BrowserHostDeps = {
      pushEvent: (e) => events.push(e),
      webviewFactory: () => view,
      cdpBridge: fakeBridge(),
      downloadBridge: {
        configure: async () => true,
        onEvent: (h) => {
          downloadHandler = h;
        },
      },
    };
    const host = createBrowserHost(deps);
    await host.execute({ kind: "openTab", tabId: "t1", url: "http://x/" });
    view.fire("dom-ready");
    await new Promise((r) => setTimeout(r, 0));
    expect(downloadHandler).toBeDefined();

    downloadHandler!(42, {
      filename: "report.csv",
      path: "/tmp/cp-dl/ab12-report.csv",
      sizeBytes: 123,
    });
    const dl = events.filter((e) => (e as { kind?: string }).kind === "download");
    expect(dl.length).toBe(1);
    expect((dl[0] as { tabId: string }).tabId).toBe("t1");
    expect((dl[0] as { entry: { filename: string } }).entry.filename).toBe("report.csv");
  });

  test("download events for unknown webcontents are dropped", async () => {
    const events: unknown[] = [];
    let downloadHandler: ((wcId: number, entry: unknown) => void) | undefined;
    const view = fakeWebview(42);
    const deps: BrowserHostDeps = {
      pushEvent: (e) => events.push(e),
      webviewFactory: () => view,
      cdpBridge: fakeBridge(),
      downloadBridge: {
        configure: async () => true,
        onEvent: (h) => {
          downloadHandler = h;
        },
      },
    };
    const host = createBrowserHost(deps);
    await host.execute({ kind: "openTab", tabId: "t1", url: "http://x/" });
    view.fire("dom-ready");
    await new Promise((r) => setTimeout(r, 0));

    downloadHandler!(999, { filename: "stray.bin", path: "/x", sizeBytes: 1 });
    expect(events.filter((e) => (e as { kind?: string }).kind === "download").length).toBe(0);
  });

  test("configureDownloads without a bridge fails honestly", async () => {
    const events: unknown[] = [];
    const view = fakeWebview(42);
    const host = createBrowserHost({
      pushEvent: (e) => events.push(e),
      webviewFactory: () => view,
    });
    await expect(host.execute({ kind: "configureDownloads", dir: "/tmp/x" })).rejects.toThrow(/unsupported|bridge/i);
  });
});

describe("host executor download byte serving", () => {
  test("readFileBytes answers base64 content through the file bridge", async () => {
    const events: unknown[] = [];
    const host = createBrowserHost({
      pushEvent: (e) => events.push(e),
      webviewFactory: () => fakeWebview(42),
      fileBridge: {
        probeFiles: async () => [],
        stageFile: async () => "/x",
        readFileBytes: async (path: string) => (path === "/dl/a.bin" ? Buffer.from("payload").toString("base64") : null),
      } as never,
    });
    const result = await host.execute({
      kind: "readFileBytes",
      path: "/dl/a.bin",
    });
    expect(result).toEqual({
      bytesBase64: Buffer.from("payload").toString("base64"),
    });
  });

  test("readFileBytes reports absent files honestly without throwing", async () => {
    const events: unknown[] = [];
    const host = createBrowserHost({
      pushEvent: (e) => events.push(e),
      webviewFactory: () => fakeWebview(42),
      fileBridge: {
        probeFiles: async () => [],
        stageFile: async () => "/x",
        readFileBytes: async () => null,
      } as never,
    });
    const result = await host.execute({
      kind: "readFileBytes",
      path: "/dl/gone.bin",
    });
    expect(result).toEqual({ bytesBase64: null });
  });

  test("readFileBytes without a file bridge fails honestly", async () => {
    const events: unknown[] = [];
    const host = createBrowserHost({
      pushEvent: (e) => events.push(e),
      webviewFactory: () => fakeWebview(42),
    });
    await expect(host.execute({ kind: "readFileBytes", path: "/dl/a.bin" })).rejects.toThrow(/unsupported|bridge/i);
  });
});

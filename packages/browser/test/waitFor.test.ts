import { describe, expect, test } from "vitest";
import { BrowserSessionManager } from "../src/manager.js";
import type { BrowserBackend, BrowserTabState, BrowserSnapshot, BrowserImage, BrowserActionResult, BrowserCapabilities } from "../src/types.js";

function fakeBackend(opts: { evaluateResults?: unknown[] } = {}): BrowserBackend {
  const queue = [...(opts.evaluateResults ?? [])];
  return {
    kind: "playwright",
    capabilities: (): BrowserCapabilities => ({
      network: false,
      console: false,
      upload: false,
      download: false,
      multiFrame: false,
      trace: false,
    }),
    traceStart: async () => {
      throw new Error("trace unsupported in this fake");
    },
    traceStop: async () => {
      throw new Error("trace unsupported in this fake");
    },
    openTab: async (input): Promise<BrowserTabState> => ({
      tabId: "tab_1",
      url: input.url ?? "about:blank",
      title: "",
      generation: 1,
    }),
    closeTab: async () => {},
    navigate: async (tabId, url): Promise<BrowserTabState> => ({
      tabId,
      url,
      title: "",
      generation: 2,
    }),
    snapshot: async (tabId): Promise<BrowserSnapshot> => ({
      tabId,
      generation: 1,
      nodes: [],
    }),
    screenshot: async (): Promise<BrowserImage> => ({
      bytes: new Uint8Array(),
      width: 1,
      height: 1,
    }),
    click: async (tabId): Promise<BrowserActionResult> => ({
      tabId,
      generation: 1,
      url: "",
    }),
    fill: async (tabId): Promise<BrowserActionResult> => ({
      tabId,
      generation: 1,
      url: "",
    }),
    press: async (tabId): Promise<BrowserActionResult> => ({
      tabId,
      generation: 1,
      url: "",
    }),
    scroll: async (tabId): Promise<BrowserActionResult> => ({
      tabId,
      generation: 1,
      url: "",
    }),
    evaluate: async () => (queue.length > 1 ? queue.shift() : queue[0]),
    consoleEntries: async () => [],
    networkEntries: async () => [],
    close: async () => {},
  };
}

describe("manager waitFor", () => {
  test("resolves when the condition becomes true on a later poll", async () => {
    const manager = new BrowserSessionManager({
      backendFactory: () => fakeBackend({ evaluateResults: [false, false, true] }),
    });
    await manager.openTab({ url: "http://x/" });
    const outcome = await manager.waitFor("tab_1", {
      selector: "#ready",
      timeoutMs: 3000,
      intervalMs: 5,
    });
    expect(outcome.met).toBe(true);
  });

  test("times out with an honest unmet result", async () => {
    const manager = new BrowserSessionManager({
      backendFactory: () => fakeBackend({ evaluateResults: [false] }),
    });
    await manager.openTab({ url: "http://x/" });
    const outcome = await manager.waitFor("tab_1", {
      selector: "#never",
      timeoutMs: 30,
      intervalMs: 5,
    });
    expect(outcome.met).toBe(false);
  });

  test("url conditions evaluate against the current location", async () => {
    const seen: string[] = [];
    const backend = fakeBackend({ evaluateResults: [true] });
    const orig = backend.evaluate;
    backend.evaluate = async (tabId, source) => {
      seen.push(source);
      return orig(tabId, source);
    };
    const manager = new BrowserSessionManager({
      backendFactory: () => backend,
    });
    await manager.openTab({ url: "http://x/" });
    const outcome = await manager.waitFor("tab_1", {
      urlContains: "/done",
      timeoutMs: 100,
      intervalMs: 5,
    });
    expect(outcome.met).toBe(true);
    expect(seen[0]).toContain("/done");
  });
});

describe("waitFor against real chrome", () => {
  test("selector and text conditions evaluate correctly in a live page", async () => {
    const { createPlaywrightBackend, resolveBrowserExecutable } = await import("../src/backendPlaywright.js");
    const { createServer } = await import("node:http");
    const exe = resolveBrowserExecutable({});
    if (!exe) return;
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<html><body><div id="target" style="display:none">hidden</div><script>
        setTimeout(() => {
          const el = document.getElementById('target');
          el.style.display = 'block';
          el.textContent = 'now-visible';
        }, 150);
      </script></body></html>`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as { port: number }).port;
      const backend = await createPlaywrightBackend({
        executablePath: exe,
        headless: true,
        allowLocal: true,
      });
      const manager = new BrowserSessionManager({
        backendFactory: () => backend,
      });
      const tab = await manager.openTab({ url: `http://127.0.0.1:${port}/` });
      const met = await manager.waitFor(tab.tabId, {
        selector: "#target",
        text: "now-visible",
        timeoutMs: 3000,
      });
      expect(met.met).toBe(true);
      const urlMet = await manager.waitFor(tab.tabId, {
        urlContains: "127.0.0.1",
        timeoutMs: 500,
      });
      expect(urlMet.met).toBe(true);
      const unmet = await manager.waitFor(tab.tabId, {
        text: "never-appears",
        timeoutMs: 100,
      });
      expect(unmet.met).toBe(false);
      await backend.close();
    } finally {
      await new Promise((r) => server.close(r));
    }
  }, 20_000);
});

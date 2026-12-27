import { createServer } from "node:http";
import { describe, expect, test } from "vitest";
import { createPlaywrightBackend, resolveBrowserExecutable } from "../src/backendPlaywright.js";
import { BrowserSessionManager } from "../src/manager.js";

const exe = resolveBrowserExecutable({});
const run = exe ? test : test.skip;

describe("manager performanceSummary", () => {
  test("passes the evaluate result through as a structured summary", async () => {
    const shaped = {
      navigation: { type: "navigate" },
      paint: [],
      resources: { count: 3 },
      memory: null,
    };
    const backend = {
      kind: "playwright" as const,
      capabilities: () => ({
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
      openTab: async () => ({
        tabId: "tab_1",
        url: "http://x/",
        title: "",
        generation: 1,
      }),
      closeTab: async () => {},
      navigate: async (tabId: string, url: string) => ({
        tabId,
        url,
        title: "",
        generation: 2,
      }),
      snapshot: async (tabId: string) => ({ tabId, generation: 1, nodes: [] }),
      screenshot: async () => ({
        bytes: new Uint8Array(),
        width: 1,
        height: 1,
      }),
      click: async (tabId: string) => ({ tabId, generation: 1, url: "" }),
      fill: async (tabId: string) => ({ tabId, generation: 1, url: "" }),
      press: async (tabId: string) => ({ tabId, generation: 1, url: "" }),
      scroll: async (tabId: string) => ({ tabId, generation: 1, url: "" }),
      evaluate: async () => shaped,
      consoleEntries: async () => [],
      networkEntries: async () => [],
      upload: async (tabId: string) => ({ tabId, generation: 1, url: "" }),
      downloadEntries: async () => [],
      close: async () => {},
    };
    const manager = new BrowserSessionManager({
      backendFactory: () => backend,
    });
    await manager.openTab({ url: "http://x/" });
    const summary = await manager.performanceSummary("tab_1");
    expect(summary).toEqual(shaped);
  });

  run(
    "real chrome: navigation/paint/resource entries with redacted query values",
    async () => {
      const server = createServer((req, res) => {
        if (req.url?.startsWith("/script.js")) {
          res.writeHead(200, { "content-type": "text/javascript" });
          res.end("window.__loaded = true;");
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<html><head><script src="/script.js?session=abc123secret"></script></head>
        <body><h1>perf fixture</h1></body></html>`);
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      try {
        const port = (server.address() as { port: number }).port;
        const backend = await createPlaywrightBackend({
          executablePath: exe!,
          headless: true,
          allowLocal: true,
        });
        const manager = new BrowserSessionManager({
          backendFactory: () => backend,
        });
        const tab = await manager.openTab({ url: `http://127.0.0.1:${port}/` });
        await manager.waitFor(tab.tabId, { selector: "h1", timeoutMs: 3000 });
        let summary = (await manager.performanceSummary(tab.tabId)) as {
          navigation: { type: string; loadMs: number } | null;
          paint: Array<{ name: string }>;
          resources: { count: number; slowest: Array<{ name: string }> };
        };
        // Paint entries commit a frame or two after the DOM is queryable —
        // poll rather than freeze a race into the test.
        const deadline = Date.now() + 5000;
        while (summary.paint.length === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50));
          summary = (await manager.performanceSummary(tab.tabId)) as typeof summary;
        }
        expect(summary.navigation).toBeTruthy();
        expect(summary.navigation!.type).toBe("navigate");
        expect(summary.navigation!.loadMs).toBeGreaterThan(0);
        expect(summary.paint.some((p) => p.name === "first-paint" || p.name === "first-contentful-paint")).toBe(true);
        expect(summary.resources.count).toBeGreaterThanOrEqual(1);
        const names = summary.resources.slowest.map((r) => r.name).join(" ");
        expect(names).toContain("script.js");
        expect(names).not.toContain("abc123secret");
        expect(names).toContain("session=•");
        await backend.close();
      } finally {
        await new Promise((r) => server.close(r));
      }
    },
    20_000,
  );
});

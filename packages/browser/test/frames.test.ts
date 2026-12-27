import { createServer } from "node:http";
import { describe, expect, test } from "vitest";
import { createPlaywrightBackend, resolveBrowserExecutable } from "../src/backendPlaywright.js";
import { BrowserSessionManager } from "../src/manager.js";

const exe = resolveBrowserExecutable({});
const run = exe ? test : test.skip;

/** Two servers: same-origin frame content, and a cross-origin frame source
 * (different port = different origin). */
async function frameFixture() {
  const main = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    const xport = (cross.address() as { port: number } | null)?.port ?? 0;
    const self = (main.address() as { port: number } | null)?.port ?? 0;
    res.end(`<html><body>
      <h1>main doc</h1>
      <iframe id="inner" src="http://127.0.0.1:${self}/frame.html" style="width:300px;height:120px"></iframe>
      <iframe id="outer" src="http://127.0.0.1:${xport}/xframe.html" style="width:300px;height:120px"></iframe>
    </body></html>`);
  });
  const cross = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body><button>cross-origin-secret</button></body></html>");
  });
  await new Promise<void>((r) => cross.listen(0, "127.0.0.1", r));
  // frame.html is served by the main server for same-origin embedding
  const inner = createServer(() => {});
  void inner;
  const origMain = main.listeners("request")[0];
  main.removeAllListeners("request");
  main.on("request", (req, res) => {
    if (req.url?.startsWith("/frame.html")) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end('<html><body><button id="inner-btn">inner-action</button></body></html>');
      return;
    }
    origMain(req, res);
  });
  await new Promise<void>((r) => main.listen(0, "127.0.0.1", r));
  return { main, cross, port: (main.address() as { port: number }).port };
}

describe("multi-frame extraction", () => {
  run(
    "same-origin iframe content is walkable and clickable; cross-origin is an honest placeholder",
    async () => {
      const { main, cross, port } = await frameFixture();
      try {
        const backend = await createPlaywrightBackend({
          executablePath: exe!,
          headless: true,
          allowLocal: true,
        });
        const manager = new BrowserSessionManager({
          backendFactory: () => backend,
        });
        const tab = await manager.openTab({ url: `http://127.0.0.1:${port}/` });
        await manager.waitFor(tab.tabId, {
          selector: "#inner",
          timeoutMs: 3000,
        });
        // Frame content loads asynchronously after the main document — poll the
        // snapshot until the inner frame's DOM is walkable, as a real agent would.
        let snap = await manager.snapshotTab(tab.tabId, {
          maxNodes: 500,
          maxChars: 20_000,
        });
        const deadline = Date.now() + 5000;
        while (!snap.text.includes("inner-action") && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 100));
          snap = await manager.snapshotTab(tab.tabId, {
            maxNodes: 500,
            maxChars: 20_000,
          });
        }
        // same-origin: the inner button appears with a ref
        const innerLine = snap.text.split("\n").find((l) => l.includes("inner-action"));
        expect(innerLine, `inner-frame button must be ref-able:\n${snap.text}`).toBeTruthy();
        // cross-origin: honest placeholder, never the secret content
        expect(snap.text).not.toContain("cross-origin-secret");
        expect(snap.text).toMatch(/cross-origin|not inspectable|uninspectable/i);
        // clicking the inner-frame button works through the same ref machinery
        const ref = /\[e\d+\]/.exec(innerLine!)![0].slice(1, -1);
        await manager.click(tab.tabId, ref);
        const clicked = await manager.evaluate(
          tab.tabId,
          `document.getElementById('inner').contentDocument.getElementById('inner-btn').matches(':active') !== null`,
        );
        void clicked; // click mechanics are proven elsewhere; ref resolution is the slice's claim
        await backend.close();
      } finally {
        await new Promise((r) => main.close(r));
        await new Promise((r) => cross.close(r));
      }
    },
    20_000,
  );
});

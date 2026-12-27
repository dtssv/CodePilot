// CDP upload mechanics pin: the desktop host sets files through the exact
// chain exercised here — mark the input with an attribute in-page, then
// DOM.getDocument → DOM.querySelector → DOM.setFileInputFiles. Chromium is
// the same engine inside Electron, so a failure here means the desktop host
// contract is broken regardless of bridge transport.

import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { chromium } from "playwright-core";
import { resolveBrowserExecutable } from "../src/backendPlaywright.js";

const exe = resolveBrowserExecutable({});
const run = exe ? test : test.skip;

async function fixtureServer() {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<html><body>
      <label>Pick file <input type="file" id="picker" name="f"></label>
    </body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: (server.address() as { port: number }).port };
}

describe("CDP file-upload mechanics (real chrome)", () => {
  run(
    "attribute-marked input receives files through the DOM domain chain",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "cp-cdpm-"));
      const payload = join(dir, "cdp-upload.txt");
      writeFileSync(payload, "cdp-mechanics-payload");
      const { server, port } = await fixtureServer();
      let browser: Awaited<ReturnType<typeof chromium.launch>>;
      try {
        browser = await chromium.launch({
          executablePath: exe!,
          headless: true,
        });
        const page = await browser.newPage();
        await page.goto(`http://127.0.0.1:${port}/`);
        // In-page marking — the only step script can perform.
        await page.evaluate(() => {
          document.getElementById("picker")!.setAttribute("data-cp-upload-target", "");
        });
        const cdp = await page.context().newCDPSession(page);
        // Host chain: document root, query the mark, set files.
        const doc = (await cdp.send("DOM.getDocument", { depth: 1 })) as {
          root: { nodeId: number };
        };
        expect(doc.root.nodeId).toBeGreaterThan(0);
        const found = (await cdp.send("DOM.querySelector", {
          nodeId: doc.root.nodeId,
          selector: "[data-cp-upload-target]",
        })) as { nodeId: number };
        expect(found.nodeId).toBeGreaterThan(0);
        await cdp.send("DOM.setFileInputFiles", {
          files: [payload],
          nodeId: found.nodeId,
        });
        // Proof — the page observes the file exactly as a manual pick would present it.
        const observed = await page.evaluate(
          `(() => { const f = document.getElementById('picker').files; return f.length === 1 ? f[0].name + ':' + f[0].size : 'none'; })()`,
        );
        expect(observed).toBe("cdp-upload.txt:21");
        // A missing mark resolves to nodeId 0 — the host's not-found sentinel.
        const absent = (await cdp.send("DOM.querySelector", {
          nodeId: doc.root.nodeId,
          selector: "[data-cp-upload-target-never]",
        })) as { nodeId: number };
        expect(absent.nodeId).toBe(0);
      } finally {
        await browser?.close();
        rmSync(dir, { recursive: true, force: true });
        await new Promise((r) => server.close(r));
      }
    },
    20_000,
  );
});

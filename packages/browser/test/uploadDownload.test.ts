import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { createPlaywrightBackend, resolveBrowserExecutable } from "../src/backendPlaywright.js";
import { BrowserSessionManager } from "../src/manager.js";

const exe = resolveBrowserExecutable({});
const run = exe ? test : test.skip;

/** Serve an upload form plus a link that triggers a real download. */
async function fixtureServer() {
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/file.bin")) {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-disposition": 'attachment; filename="fixture-download.bin"',
      });
      res.end(Buffer.from("download-payload-0123456789"));
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<html><body>
      <form action="/upload" method="post" enctype="multipart/form-data">
        <label>Pick file <input type="file" id="picker" name="f"></label>
      </form>
      <a href="/file.bin" download>get file</a>
    </body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: (server.address() as { port: number }).port };
}

describe("upload/download controlled channel (real chrome)", () => {
  run(
    "upload sets files on the input element in-page",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "cp-ul-"));
      const payload = join(dir, "upload-me.txt");
      writeFileSync(payload, "controlled-upload-payload");
      const { server, port } = await fixtureServer();
      let backend: Awaited<ReturnType<typeof createPlaywrightBackend>> | undefined;
      try {
        backend = await createPlaywrightBackend({
          executablePath: exe!,
          headless: true,
          downloadDir: dir,
          allowLocal: true,
        });
        const manager = new BrowserSessionManager({
          backendFactory: () => backend,
        });
        const tab = await manager.openTab({ url: `http://127.0.0.1:${port}/` });
        const snap = await manager.snapshotTab(tab.tabId, {
          maxNodes: 500,
          maxChars: 20_000,
        });
        const line = snap.text.split("\n").find((l) => l.includes("Pick file"));
        expect(line, `file input must be ref-able in the snapshot text:\n${snap.text}`).toBeTruthy();
        const ref = /\[e\d+\]/.exec(line!)![0].slice(1, -1);
        await manager.upload(tab.tabId, ref, [payload]);
        const observed = await manager.evaluate(
          tab.tabId,
          `(() => { const f = document.getElementById('picker').files; return f.length === 1 ? f[0].name + ':' + f[0].size : 'none'; })()`,
        );
        expect(observed).toBe("upload-me.txt:25");
      } finally {
        await backend?.close();
        await new Promise((r) => server.close(r));
      }
    },
    60_000,
  );

  run(
    "a page-triggered download lands in the controlled directory",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "cp-dl-"));
      const { server, port } = await fixtureServer();
      try {
        const backend = await createPlaywrightBackend({
          executablePath: exe!,
          headless: true,
          downloadDir: dir,
          allowLocal: true,
        });
        const manager = new BrowserSessionManager({
          backendFactory: () => backend,
        });
        const tab = await manager.openTab({ url: `http://127.0.0.1:${port}/` });
        await manager.evaluate(tab.tabId, `document.querySelector('a[download]').click()`);
        const deadline = Date.now() + 8000;
        let entries: Awaited<ReturnType<BrowserSessionManager["downloadEntries"]>> = [];
        while (Date.now() < deadline) {
          entries = await manager.downloadEntries(tab.tabId);
          if (entries.length > 0 && entries[0].sizeBytes > 0) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        expect(entries.length).toBe(1);
        expect(entries[0].filename).toBe("fixture-download.bin");
        expect(entries[0].path.startsWith(dir)).toBe(true);
        expect(existsSync(entries[0].path)).toBe(true);
        expect(readFileSync(entries[0].path, "utf8")).toBe("download-payload-0123456789");
        await backend.close();
      } finally {
        await new Promise((r) => server.close(r));
      }
    },
    20_000,
  );

  run(
    "upload rejects a path that does not exist",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "cp-ulx-"));
      const { server, port } = await fixtureServer();
      try {
        const backend = await createPlaywrightBackend({
          executablePath: exe!,
          headless: true,
          downloadDir: dir,
          allowLocal: true,
        });
        const manager = new BrowserSessionManager({
          backendFactory: () => backend,
        });
        const tab = await manager.openTab({ url: `http://127.0.0.1:${port}/` });
        const snap = await manager.snapshotTab(tab.tabId, {
          maxNodes: 500,
          maxChars: 20_000,
        });
        const line = snap.text.split("\n").find((l) => l.includes("Pick file"));
        const ref = /\[e\d+\]/.exec(line!)![0].slice(1, -1);
        await expect(manager.upload(tab.tabId, ref, [join(dir, "nonexistent.txt")])).rejects.toThrow(/not a readable file/i);
        await backend.close();
      } finally {
        await new Promise((r) => server.close(r));
      }
    },
    20_000,
  );
});

describe("desktop capability surface", () => {
  test("desktop backend advertises upload and download; multi-frame stays out of scope", async () => {
    const { createDesktopBackend } = await import("../src/backendDesktop.js");
    const sent: unknown[] = [];
    const backend = createDesktopBackend({
      channel: {
        send: (cmd) => {
          sent.push(cmd);
          return Promise.resolve({
            tabId: "t",
            url: "",
            title: "",
            generation: 1,
          });
        },
        onEvent: () => {},
      },
    });
    expect(backend.capabilities().upload).toBe(true);
    expect(backend.capabilities().download).toBe(true);
    expect(backend.capabilities().multiFrame).toBe(false);
  });
});

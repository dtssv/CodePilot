import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe } from "vitest";
import { createDesktopBackend } from "../src/backendDesktop.js";
import { createPlaywrightBackend, resolveBrowserExecutable } from "../src/backendPlaywright.js";
import { describeBrowserBackendContract, type BrowserBackendContractFixture } from "./backendContract.js";
import { createPlaywrightDesktopHost } from "./desktopHostHarness.js";

const LOGIN_PAGE = `<!doctype html><html><head><title>contract fixture</title></head><body>
<h1>contract fixture</h1>
<form onsubmit="event.preventDefault(); document.getElementById('out').textContent='clicked:'+document.getElementById('user').value">
<label>user <input id="user" type="text" name="user"></label>
<label>pass <input id="pass" type="password" name="pass"></label>
<label>card <input id="card" type="text" autocomplete="cc-number" name="card"></label>
<label>pick <input id="picker" type="file" name="f"></label>
<button id="go" type="submit">sign in</button>
</form>
<div id="out"></div>
<a href="/next">next page</a>
<a id="download" href="/download.bin" download>get file</a>
</body></html>`;

const NEXT_PAGE = `<!doctype html><html><body><h1>next page</h1><button id="other" type="button">other</button></body></html>`;
const DOWNLOAD_PAYLOAD = "contract-download-payload-0123456789";
const UPLOAD_CONTENT = "controlled-upload-payload";

const executable = resolveBrowserExecutable({});
if (!executable && process.env.CODEPILOT_REQUIRE_BROWSER_CONTRACT === "1") {
  throw new Error("browser backend contract requires Chrome/Chromium (set CODEPILOT_BROWSER_EXECUTABLE)");
}
const run = executable ? describe : describe.skip;

describe("shared BrowserBackend contract", () => {
  let server: Server;
  let fixture: BrowserBackendContractFixture;
  let root: string;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "cp-browser-contract-"));
    const uploadFile = join(root, "contract-upload.txt");
    writeFileSync(uploadFile, UPLOAD_CONTENT);
    const downloadDir = join(root, "downloads");
    fixture = {
      baseUrl: "",
      uploadFile,
      uploadExpected: `contract-upload.txt:${Buffer.byteLength(UPLOAD_CONTENT)}`,
      downloadDir,
      downloadFilename: "contract-download.bin",
      downloadPayload: DOWNLOAD_PAYLOAD,
    };
    server = createServer((req, res) => {
      if (req.url?.startsWith("/api/data")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (req.url?.startsWith("/missing")) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("missing");
        return;
      }
      if (req.url?.startsWith("/download.bin")) {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="contract-download.bin"',
        });
        res.end(Buffer.from(DOWNLOAD_PAYLOAD));
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(req.url === "/next" ? NEXT_PAGE : LOGIN_PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no fixture address");
    fixture.baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    if (root) rmSync(root, { recursive: true, force: true });
  });

  run("playwright (real Chrome)", () => {
    describeBrowserBackendContract({
      label: "playwright (real Chrome)",
      fixture: () => fixture,
      createBackend: () =>
        createPlaywrightBackend({
          executablePath: executable!,
          headless: true,
          allowLocal: true,
          downloadDir: fixture.downloadDir,
        }),
    });
  });

  run("desktop (Playwright-backed host channel)", () => {
    describeBrowserBackendContract({
      label: "desktop (Playwright-backed host channel)",
      fixture: () => fixture,
      createBackend: async () => {
        const host = await createPlaywrightDesktopHost({
          executablePath: executable!,
          downloadDir: fixture.downloadDir,
          allowLocal: true,
        });
        return createDesktopBackend({
          channel: host.channel,
          downloadDir: fixture.downloadDir,
          allowLocal: true,
        });
      },
    });
  });
});

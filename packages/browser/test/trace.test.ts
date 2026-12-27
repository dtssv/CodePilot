import { createServer } from "node:http";
import { describe, expect, test } from "vitest";
import { createPlaywrightBackend, resolveBrowserExecutable } from "../src/backendPlaywright.js";

const exe = resolveBrowserExecutable({});
const run = exe ? test : test.skip;

async function fixtureServer() {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body><h1>trace-fixture</h1></body></html>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: (server.address() as { port: number }).port };
}

describe("playwright backend trace capture (real chrome)", () => {
  run(
    "start/stop produces a valid trace.zip capturing the recorded window",
    async () => {
      const { server, port } = await fixtureServer();
      const backend = await createPlaywrightBackend({
        executablePath: exe!,
        headless: true,
        allowLocal: true,
      });
      try {
        await backend.traceStart();
        const tab = await backend.openTab({ url: `http://127.0.0.1:${port}/` });
        await backend.evaluate(tab.tabId, "1+1");
        const zip = await backend.traceStop();
        // zip magic bytes PK\x03\x04
        expect(zip.length).toBeGreaterThan(100);
        expect(zip[0]).toBe(0x50);
        expect(zip[1]).toBe(0x4b);
        // Entries list lives in plaintext filenames within the zip — trace
        // archives always carry trace.trace (the event stream).
        const text = Buffer.from(zip).toString("latin1");
        expect(text).toContain("trace.trace");
        await backend.close();
      } finally {
        await new Promise((r) => server.close(r));
      }
    },
    20_000,
  );

  run(
    "double start fails honestly",
    async () => {
      const backend = await createPlaywrightBackend({
        executablePath: exe!,
        headless: true,
        allowLocal: true,
      });
      await backend.traceStart();
      await expect(backend.traceStart()).rejects.toThrow(/already/i);
      await backend.traceStop();
      await backend.close();
    },
    20_000,
  );

  run(
    "stop without start fails honestly",
    async () => {
      const backend = await createPlaywrightBackend({
        executablePath: exe!,
        headless: true,
        allowLocal: true,
      });
      await expect(backend.traceStop()).rejects.toThrow(/no trace recording/);
      await backend.close();
    },
    20_000,
  );

  run(
    "both backends advertise trace capability",
    async () => {
      const backend = await createPlaywrightBackend({
        executablePath: exe!,
        headless: true,
        allowLocal: true,
      });
      expect(backend.capabilities().trace).toBe(true);
      await backend.close();
      const { createDesktopBackend } = await import("../src/backendDesktop.js");
      const desktop = createDesktopBackend({
        channel: { send: () => Promise.resolve(null), onEvent: () => {} },
      });
      expect(desktop.capabilities().trace).toBe(true);
      await desktop.close();
    },
    20_000,
  );
});

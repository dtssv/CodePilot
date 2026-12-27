import { describe, expect, test } from "vitest";
import { createServer, type Server } from "node:http";
import { createPlaywrightBackend, resolveBrowserExecutable } from "../src/backendPlaywright.js";
import { createDesktopBackend, type DesktopBackendChannel } from "../src/backendDesktop.js";

const exe = resolveBrowserExecutable({});

describe("network entries (playwright backend, real chrome)", () => {
  test.skipIf(!exe)(
    "captures method/url/status/type, redacts query values, clears on navigation",
    async () => {
      let server: Server | undefined;
      try {
        server = createServer((req, res) => {
          if (req.url?.startsWith("/api/data")) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{}");
            return;
          }
          if (req.url?.startsWith("/missing")) {
            res.writeHead(404, { "content-type": "text/plain" });
            res.end("nope");
            return;
          }
          res.writeHead(200, { "content-type": "text/html" });
          res.end(
            req.url === "/next"
              ? "<html><body>next</body></html>"
              : `<html><body><script>
                fetch('/api/data?token=secret-value&mode=safe').catch(() => {});
                fetch('/missing').catch(() => {});
              </script></body></html>`,
          );
        });
        await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
        const port = (server.address() as { port: number }).port;
        const backend = await createPlaywrightBackend({
          executablePath: exe!,
          headless: true,
          allowLocal: true,
        });
        const tab = await backend.openTab({ url: `http://127.0.0.1:${port}/` });
        await new Promise((r) => setTimeout(r, 700));
        const entries = await backend.networkEntries(tab.tabId);
        const api = entries.find((e) => e.url.includes("/api/data"));
        expect(api).toBeTruthy();
        expect(api!.method).toBe("GET");
        expect(api!.status).toBe(200);
        // query values are redacted — keys survive for debugging, secrets never do
        expect(api!.url).toContain("token");
        expect(api!.url).not.toContain("secret-value");
        expect(api!.url).toContain("mode");
        const missing = entries.find((e) => e.url.includes("/missing"));
        expect(missing?.status).toBe(404);
        // the document request itself is captured too
        expect(entries.some((e) => e.resourceType === "document")).toBe(true);
        await backend.navigate(tab.tabId, `http://127.0.0.1:${port}/next`);
        await new Promise((r) => setTimeout(r, 400));
        const after = await backend.networkEntries(tab.tabId);
        expect(after.find((e) => e.url.includes("/api/data"))).toBeUndefined();
        await backend.close();
      } finally {
        if (server) await new Promise((r) => server!.close(r));
      }
    },
    30_000,
  );

  test.skipIf(!exe)(
    "failed requests carry the failure reason instead of a status",
    async () => {
      let server: Server | undefined;
      try {
        // serve the document, then kill the server so the subrequest fails
        server = createServer((_req, res) => {
          res.writeHead(200, { "content-type": "text/html" });
          res.end(`<html><body><script>fetch('http://127.0.0.1:1/unreachable').catch(() => {});</script></body></html>`);
        });
        await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
        const port = (server.address() as { port: number }).port;
        const backend = await createPlaywrightBackend({
          executablePath: exe!,
          headless: true,
          allowLocal: true,
        });
        const tab = await backend.openTab({ url: `http://127.0.0.1:${port}/` });
        await new Promise((r) => setTimeout(r, 900));
        const entries = await backend.networkEntries(tab.tabId);
        const failed = entries.find((e) => e.url.includes("unreachable"));
        expect(failed).toBeTruthy();
        expect(failed!.failure).toBeTruthy();
        expect(failed!.status).toBeUndefined();
        await backend.close();
      } finally {
        if (server) await new Promise((r) => server!.close(r));
      }
    },
    30_000,
  );
});

describe("network entries (desktop backend)", () => {
  test("host network events accumulate per tab, navigation clears, capabilities advertise support", async () => {
    const listeners: Array<(event: never) => void> = [];
    const channel: DesktopBackendChannel = {
      send: async (command) => {
        if ((command as { kind: string }).kind === "openTab") return { url: "http://x/", title: "" };
        return null;
      },
      onEvent: (handler) => listeners.push(handler as never),
    };
    const backend = createDesktopBackend({ channel });
    expect(backend.capabilities().network).toBe(true);
    const tab = await backend.openTab({ url: "http://x/" });
    for (const l of listeners) {
      l({
        kind: "network",
        tabId: tab.tabId,
        entry: {
          method: "POST",
          url: "http://x/api?token=•",
          resourceType: "fetch",
          status: 200,
          durationMs: 42,
          ts: 1,
        },
      } as never);
    }
    const entries = await backend.networkEntries(tab.tabId);
    expect(entries.length).toBe(1);
    expect(entries[0]!.status).toBe(200);
    for (const l of listeners) l({ kind: "navigated", tabId: tab.tabId, url: "http://x/next" } as never);
    expect((await backend.networkEntries(tab.tabId)).length).toBe(0);
  });
});

import { describe, expect, test } from "vitest";
import { createServer, type Server } from "node:http";
import { createPlaywrightBackend, resolveBrowserExecutable } from "../src/backendPlaywright.js";
import { createDesktopBackend, type DesktopBackendChannel } from "../src/backendDesktop.js";

const exe = resolveBrowserExecutable({});

describe("console entries (playwright backend, real chrome)", () => {
  test.skipIf(!exe)(
    "captures console messages and page errors, cleared on navigation",
    async () => {
      let server: Server | undefined;
      try {
        server = createServer((req, res) => {
          res.writeHead(200, { "content-type": "text/html" });
          res.end(
            req.url === "/next"
              ? "<html><body>next page</body></html>"
              : `<html><body><script>
                console.log("hello-console");
                console.error("bad-console");
                setTimeout(() => { throw new Error("page-exploded"); }, 0);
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
        await new Promise((r) => setTimeout(r, 500));
        const entries = await backend.consoleEntries(tab.tabId);
        const texts = entries.map((e) => e.text);
        expect(texts.some((t) => t.includes("hello-console"))).toBe(true);
        expect(texts.some((t) => t.includes("bad-console"))).toBe(true);
        expect(entries.some((e) => e.kind === "pageerror" && e.text.includes("page-exploded"))).toBe(true);
        expect(entries.find((e) => e.text.includes("hello-console"))?.level).toBe("log");
        expect(entries.find((e) => e.text.includes("bad-console"))?.level).toBe("error");
        // navigation clears the old page's console — stale noise must not leak
        await backend.navigate(tab.tabId, `http://127.0.0.1:${port}/next`);
        await new Promise((r) => setTimeout(r, 300));
        const after = await backend.consoleEntries(tab.tabId);
        expect(after.length).toBe(0);
        await backend.close();
      } finally {
        if (server) await new Promise((r) => server!.close(r));
      }
    },
    30_000,
  );
});

describe("console entries (desktop backend)", () => {
  test("host console events accumulate per tab and navigation clears them", async () => {
    const listeners: Array<(event: never) => void> = [];
    const channel: DesktopBackendChannel = {
      send: async (command) => {
        if ((command as { kind: string }).kind === "openTab") return { url: "http://x/", title: "" };
        return null;
      },
      onEvent: (handler) => listeners.push(handler as never),
    };
    const backend = createDesktopBackend({ channel });
    const tab = await backend.openTab({ url: "http://x/" });
    for (const l of listeners) {
      l({
        kind: "console",
        tabId: tab.tabId,
        level: "warning",
        text: "host-warn",
      } as never);
      l({
        kind: "console",
        tabId: tab.tabId,
        level: "error",
        text: "host-err",
        error: true,
      } as never);
    }
    const entries = await backend.consoleEntries(tab.tabId);
    expect(entries.map((e) => e.text)).toEqual(["host-warn", "host-err"]);
    expect(entries[1]!.kind).toBe("pageerror");
    for (const l of listeners) l({ kind: "navigated", tabId: tab.tabId, url: "http://y/" } as never);
    expect((await backend.consoleEntries(tab.tabId)).length).toBe(0);
  });
});

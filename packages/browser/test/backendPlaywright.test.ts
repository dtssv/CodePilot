import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPlaywrightBackend, resolveBrowserExecutable } from "../src/backendPlaywright.js";

const LOGIN_PAGE = `<!doctype html><html><body>
<h1>fixture login</h1>
<form>
<label>user <input id="u" type="text" name="user"></label>
<label>pass <input id="p" type="password" name="pass"></label>
<button id="go" type="button" onclick="document.getElementById('out').textContent='clicked:'+document.getElementById('u').value">sign in</button>
</form>
<div id="out"></div>
<a href="/next">next page</a>
</body></html>`;

const NEXT_PAGE = `<!doctype html><html><body><h1>next</h1><button id="b">other</button></body></html>`;

const executable = resolveBrowserExecutable({});
const itBrowser = executable ? test : test.skip;

describe("playwright backend", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(req.url === "/next" ? NEXT_PAGE : LOGIN_PAGE);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    server.close();
  });

  itBrowser(
    "opens a tab, navigates, and reports generation",
    async () => {
      const backend = await createPlaywrightBackend({
        executablePath: executable!,
        allowLocal: true,
      });
      try {
        const tab = await backend.openTab({ url: `${baseUrl}/` });
        expect(tab.generation).toBe(1);
        expect(tab.url).toContain("127.0.0.1");
      } finally {
        await backend.close();
      }
    },
    30000,
  );

  itBrowser(
    "snapshot lists interactive elements with roles and names",
    async () => {
      const backend = await createPlaywrightBackend({
        executablePath: executable!,
        allowLocal: true,
      });
      try {
        const tab = await backend.openTab({ url: `${baseUrl}/` });
        const snap = await backend.snapshot(tab.tabId, { maxNodes: 500 });
        const roles = snap.nodes.map((n) => n.role);
        expect(roles).toContain("textbox");
        expect(roles).toContain("button");
        expect(snap.nodes.some((n) => n.name.includes("user"))).toBe(true);
        expect(snap.nodes.some((n) => n.name.includes("sign in"))).toBe(true);
      } finally {
        await backend.close();
      }
    },
    30000,
  );

  itBrowser(
    "click performs a real click that page script observes",
    async () => {
      const backend = await createPlaywrightBackend({
        executablePath: executable!,
        allowLocal: true,
      });
      try {
        const tab = await backend.openTab({ url: `${baseUrl}/` });
        const snap = await backend.snapshot(tab.tabId, { maxNodes: 500 });
        const key = snap.nodes.find((r) => r.name.includes("sign in"))?.backendKey;
        expect(key).toBeTruthy();
        await backend.click(tab.tabId, key!);
        const out = await backend.evaluate(tab.tabId, "document.getElementById('out').textContent");
        expect(out).toBe("clicked:");
      } finally {
        await backend.close();
      }
    },
    30000,
  );

  itBrowser(
    "fill enters text into an input",
    async () => {
      const backend = await createPlaywrightBackend({
        executablePath: executable!,
        allowLocal: true,
      });
      try {
        const tab = await backend.openTab({ url: `${baseUrl}/` });
        const snap = await backend.snapshot(tab.tabId, { maxNodes: 500 });
        const key = snap.nodes.find((r) => r.role === "textbox" && r.name.includes("user"))?.backendKey;
        expect(key).toBeTruthy();
        await backend.fill(tab.tabId, key!, "alice");
        const value = await backend.evaluate(tab.tabId, "document.getElementById('u').value");
        expect(value).toBe("alice");
      } finally {
        await backend.close();
      }
    },
    30000,
  );

  itBrowser(
    "navigation bumps the generation",
    async () => {
      const backend = await createPlaywrightBackend({
        executablePath: executable!,
        allowLocal: true,
      });
      try {
        const tab = await backend.openTab({ url: `${baseUrl}/` });
        const after = await backend.navigate(tab.tabId, `${baseUrl}/next`);
        expect(after.generation).toBeGreaterThan(tab.generation);
        expect(after.url).toContain("/next");
      } finally {
        await backend.close();
      }
    },
    30000,
  );

  itBrowser(
    "screenshot returns png bytes with dimensions",
    async () => {
      const backend = await createPlaywrightBackend({
        executablePath: executable!,
        allowLocal: true,
      });
      try {
        const tab = await backend.openTab({ url: `${baseUrl}/` });
        const image = await backend.screenshot(tab.tabId);
        expect(image.bytes.length).toBeGreaterThan(1000);
        expect(image.bytes[0]).toBe(0x89);
        expect(image.width).toBeGreaterThan(100);
      } finally {
        await backend.close();
      }
    },
    30000,
  );

  itBrowser(
    "stale backendKey after navigation is reported, not executed",
    async () => {
      const backend = await createPlaywrightBackend({
        executablePath: executable!,
        allowLocal: true,
      });
      try {
        const tab = await backend.openTab({ url: `${baseUrl}/` });
        const snap = await backend.snapshot(tab.tabId, { maxNodes: 500 });
        const key = snap.nodes.find((r) => r.name.includes("sign in"))?.backendKey;
        expect(key).toBeTruthy();
        await backend.navigate(tab.tabId, `${baseUrl}/next`);
        await expect(backend.click(tab.tabId, key!)).rejects.toMatchObject({
          code: expect.stringMatching(/stale_ref|document_changed|no_such_ref/),
        });
      } finally {
        await backend.close();
      }
    },
    30000,
  );
});

describe("resolveBrowserExecutable", () => {
  test("explicit path wins when it exists", () => {
    const found = resolveBrowserExecutable({
      executablePath: executable ?? undefined,
    });
    if (executable) expect(found).toBe(executable);
  });

  test("missing explicit path falls through to discovery or undefined", () => {
    const found = resolveBrowserExecutable({
      executablePath: "/nonexistent/browser",
    });
    expect(found).not.toBe("/nonexistent/browser");
  });
});

describe("playwright backend failure semantics", () => {
  itBrowser(
    "navigation to a hanging endpoint surfaces navigation_failed, not a hang",
    async () => {
      const hanging = createServer((req, res) => {
        if (req.url === "/hang") {
          // never answer — the navigation timeout must fire
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body>ok</body></html>");
      });
      await new Promise<void>((r) => hanging.listen(0, "127.0.0.1", r));
      const address = hanging.address();
      if (!address || typeof address === "string") throw new Error("no address");
      const backend = await createPlaywrightBackend({
        executablePath: executable!,
        navigationTimeoutMs: 1500,
        allowLocal: true,
      });
      try {
        await expect(backend.openTab({ url: `http://127.0.0.1:${address.port}/hang` })).rejects.toMatchObject({
          code: "navigation_failed",
        });
      } finally {
        await backend.close();
        hanging.close();
      }
    },
    20000,
  );

  itBrowser(
    "redirect navigation lands on the final document with bumped generation",
    async () => {
      const redirecting = createServer((req, res) => {
        if (req.url === "/go") {
          res.writeHead(302, { location: "/dest" });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body><h1>destination</h1></body></html>");
      });
      await new Promise<void>((r) => redirecting.listen(0, "127.0.0.1", r));
      const address = redirecting.address();
      if (!address || typeof address === "string") throw new Error("no address");
      const backend = await createPlaywrightBackend({
        executablePath: executable!,
        allowLocal: true,
      });
      try {
        const tab = await backend.openTab({
          url: `http://127.0.0.1:${address.port}/go`,
        });
        expect(tab.url).toContain("/dest");
      } finally {
        await backend.close();
        redirecting.close();
      }
    },
    20000,
  );
});

describe("playwright SSRF gate", () => {
  itBrowser(
    "blocks metadata and loopback destinations unless allowLocal is set",
    async () => {
      const backend = await createPlaywrightBackend({
        executablePath: executable!,
      });
      try {
        await expect(backend.openTab({ url: "http://169.254.169.254/latest/meta-data/" })).rejects.toMatchObject({
          code: "navigation_failed",
        });
        await expect(backend.openTab({ url: "http://127.0.0.1:9/" })).rejects.toMatchObject({
          code: "navigation_failed",
        });
      } finally {
        await backend.close();
      }
    },
    20000,
  );
});

describe("sensitive-element metadata extraction", () => {
  itBrowser(
    "password inputs, submit controls, and card autocompletes are captured",
    async () => {
      const meta = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><html><body>
<form action="/x" method="post">
<label>pass <input type="password" name="pw"></label>
<label>card <input type="text" autocomplete="cc-number" name="cc"></label>
<button type="submit">place order</button>
<button type="button">plain</button>
</form>
</body></html>`);
      });
      await new Promise<void>((r) => meta.listen(0, "127.0.0.1", r));
      const address = meta.address();
      if (!address || typeof address === "string") throw new Error("no address");
      const backend = await createPlaywrightBackend({
        executablePath: executable!,
        allowLocal: true,
      });
      try {
        const tab = await backend.openTab({
          url: `http://127.0.0.1:${address.port}/`,
        });
        const snap = await backend.snapshot(tab.tabId, { maxNodes: 500 });
        const password = snap.nodes.find((n) => n.inputType === "password");
        expect(password).toBeTruthy();
        const card = snap.nodes.find((n) => n.autocomplete === "cc-number");
        expect(card).toBeTruthy();
        const submit = snap.nodes.find((n) => n.submitsForm === true);
        expect(submit?.name).toContain("place order");
        const plain = snap.nodes.find((n) => n.name === "plain");
        expect(plain?.submitsForm).toBeUndefined();
      } finally {
        await backend.close();
        meta.close();
      }
    },
    30000,
  );
});

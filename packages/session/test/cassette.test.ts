// Cassette machinery matrix: real traffic recorded against a live local
// server replays byte-identically with the server dead; redaction strips
// secrets at record time; drift and strictness failures fire precisely.

import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalizeJson, installCassette, redactHeaders, redactUrl, resolveCassetteMode } from "./helpers/cassette.js";

function tempCassette(): string {
  return join(mkdtempSync(join(tmpdir(), "cassette-")), "traffic.json");
}

async function withServer(handler: (body: string, url: string) => { status?: number; body: string }, run: (port: number) => Promise<void>): Promise<void> {
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const r = handler(body, req.url ?? "/");
      res.writeHead(r.status ?? 200, { "content-type": "application/json" });
      res.end(r.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    await run(port);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

describe("http cassette", () => {
  afterEach(() => {
    delete process.env.CODEPILOT_CASSETTE_MODE;
  });

  it("redaction strips secret headers, query params, and userinfo", () => {
    expect(
      redactHeaders({
        Authorization: "Bearer x",
        "X-Api-Key": "k",
        "content-type": "json",
      }),
    ).toEqual({
      Authorization: "[REDACTED]",
      "X-Api-Key": "[REDACTED]",
      "content-type": "json",
    });
    // The URL serializer percent-encodes userinfo — the redaction marker
    // survives in encoded form; what matters is the secret is gone.
    const redacted = redactUrl("https://user:pw@h.example/path?access_token=t&ok=1");
    expect(redacted).not.toContain("user");
    expect(redacted).not.toContain("pw@");
    expect(redacted).not.toContain("access_token=t");
    expect(redacted).toContain("ok=1");
  });

  it("canonical json comparison ignores key order", () => {
    expect(JSON.stringify(canonicalizeJson({ b: 1, a: { d: 2, c: 3 } }))).toBe(JSON.stringify(canonicalizeJson({ a: { c: 3, d: 2 }, b: 1 })));
  });

  it("records real traffic and replays it byte-identically with the server dead", async () => {
    const path = tempCassette();
    let port = 0;
    await withServer(
      (body) => ({ body: JSON.stringify({ echo: body, n: 1 }) }),
      async (p) => {
        port = p;
        const h = installCassette(path, { mode: "record" });
        const r1 = await fetch(`http://127.0.0.1:${p}/v1/chat?key=secret`, {
          method: "POST",
          headers: {
            authorization: "Bearer live-key",
            "content-type": "application/json",
          },
          body: JSON.stringify({ prompt: "hello" }),
        });
        expect(await r1.text()).toBe(JSON.stringify({ echo: JSON.stringify({ prompt: "hello" }), n: 1 }));
        const r2 = await fetch(`http://127.0.0.1:${p}/v1/models`);
        await r2.text();
        h.close();
      },
    );
    // The cassette carries no secrets.
    const onDisk = readFileSync(path, "utf-8");
    expect(onDisk).not.toContain("live-key");
    expect(onDisk).not.toContain("key=secret");
    const parsed = JSON.parse(onDisk);
    expect(parsed.version).toBe(1);
    expect(parsed.interactions).toHaveLength(2);
    expect(parsed.interactions[0].request.headers.authorization).toBe("[REDACTED]");

    // Server is dead — replay must be fully self-contained.
    const h = installCassette(path, { mode: "replay" });
    const r1 = await fetch(`http://127.0.0.1:${port}/v1/chat?key=secret`, {
      method: "POST",
      headers: {
        authorization: "Bearer live-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: "hello" }),
    });
    expect(await r1.text()).toBe(JSON.stringify({ echo: JSON.stringify({ prompt: "hello" }), n: 1 }));
    const r2 = await fetch(`http://127.0.0.1:${port}/v1/models`);
    await r2.text();
    expect(() => h.close()).not.toThrow();
    rmSync(join(path, ".."), { recursive: true, force: true });
  });

  it("drift in method, url, or body shape fails at the exact interaction", async () => {
    const path = tempCassette();
    await withServer(
      () => ({ body: "{}" }),
      async (p) => {
        const h = installCassette(path, { mode: "record" });
        await (
          await fetch(`http://127.0.0.1:${p}/x`, {
            method: "POST",
            body: JSON.stringify({ a: 1 }),
          })
        ).text();
        h.close();
      },
    );
    // Each drift assertion needs a fresh replay cursor — one claim consumes
    // the interaction regardless of whether it matched.
    const h1 = installCassette(path, { mode: "replay" });
    await expect(
      fetch(`http://127.0.0.1:1/x`, {
        method: "POST",
        body: JSON.stringify({ a: 2 }),
      }),
    ).rejects.toThrow(/drift at interaction #0.*body/);
    // A drifted claim still consumes its interaction — strictness counts
    // claims, so these cassettes close clean.
    expect(() => h1.close()).not.toThrow();
    const h2 = installCassette(path, { mode: "replay" });
    await expect(fetch(`http://127.0.0.1:1/x`, { method: "GET" })).rejects.toThrow(/method/);
    expect(() => h2.close()).not.toThrow();
  });

  it("strictness: extra requests hit exhaustion, unclaimed interactions fail close", async () => {
    const path = tempCassette();
    await withServer(
      () => ({ body: "{}" }),
      async (p) => {
        const h = installCassette(path, { mode: "record" });
        await (await fetch(`http://127.0.0.1:${p}/one`)).text();
        await (await fetch(`http://127.0.0.1:${p}/two`)).text();
        h.close();
      },
    );
    // Fewer requests than recorded: close fails.
    const h1 = installCassette(path, { mode: "replay" });
    const port = JSON.parse(readFileSync(path, "utf-8")).interactions[0].request.url.match(/:(\d+)/)[1];
    await (await fetch(`http://127.0.0.1:${port}/one`)).text();
    expect(() => h1.close()).toThrow(/unused recorded interactions/);
    // More requests than recorded: exhaustion error mid-run.
    const h2 = installCassette(path, { mode: "replay" });
    await (await fetch(`http://127.0.0.1:${port}/one`)).text();
    await (await fetch(`http://127.0.0.1:${port}/two`)).text();
    await expect(fetch(`http://127.0.0.1:${port}/three`)).rejects.toThrow(/cassette exhausted/);
    // Both recorded interactions were claimed — close restores the global
    // fetch. Leaving a cassette installed leaks it into later tests.
    h2.close();
  });

  it("key-reordered identical bodies match — canonical comparison", async () => {
    const path = tempCassette();
    let port = 0;
    await withServer(
      () => ({ body: "{}" }),
      async (p) => {
        port = p;
        const h = installCassette(path, { mode: "record" });
        await (
          await fetch(`http://127.0.0.1:${p}/x`, {
            method: "POST",
            body: '{"a":1,"b":{"c":2,"d":3}}',
          })
        ).text();
        h.close();
      },
    );
    const h = installCassette(path, { mode: "replay" });
    const r = await fetch(`http://127.0.0.1:${port}/x`, {
      method: "POST",
      body: '{"b":{"d":3,"c":2},"a":1}',
    });
    expect(r.status).toBe(200);
    expect(() => h.close()).not.toThrow();
  });

  it("mode resolution: CI forces replay, local existing replays, missing records", () => {
    const missing = join(mkdtempSync(join(tmpdir(), "cassette-mode-")), "nope.json");
    delete process.env.CI;
    expect(resolveCassetteMode(missing)).toBe("record");
    process.env.CI = "1";
    expect(resolveCassetteMode(missing)).toBe("replay");
    delete process.env.CI;
    process.env.CODEPILOT_CASSETTE_MODE = "record";
    expect(resolveCassetteMode(missing)).toBe("record");
  });
});

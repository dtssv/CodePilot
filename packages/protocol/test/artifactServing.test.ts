// Artifact serving over the daemon's HTTP listener: entry resolution,
// verbatim subpaths, trailing-slash redirect, containment, mime + nosniff.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PublishStore } from "@codepilot/core";
import { startWebSocketServer, type WebSocketServerHandle } from "../src/ws.js";

const servers: WebSocketServerHandle[] = [];
const dirs: string[] = [];
const suiteHome = process.env.CODEPILOT_HOME;
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (suiteHome === undefined) delete process.env.CODEPILOT_HOME;
  else process.env.CODEPILOT_HOME = suiteHome;
});

async function serve(): Promise<WebSocketServerHandle> {
  const handle = await startWebSocketServer({ port: 0, defaultCwd: "/tmp" });
  servers.push(handle);
  return handle;
}

describe("artifact serving", () => {
  async function setup(files: Record<string, string>, entry?: string) {
    const home = mkdtempSync(join(tmpdir(), "cp-artserve-"));
    dirs.push(home);
    process.env.CODEPILOT_HOME = home;
    const store = new PublishStore();
    const info = await store.create({
      title: "t",
      files,
      ...(entry ? { entry } : {}),
    });
    const server = await serve();
    return { id: info.id, base: `http://127.0.0.1:${server.port}` };
  }

  it("serves the entry file at the trailing-slash URL with html mime and nosniff", async () => {
    const { id, base } = await setup({
      "index.html": "<h1>hello</h1>",
      "assets/app.js": "x",
    });
    const res = await fetch(`${base}/artifacts/${id}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.text()).toBe("<h1>hello</h1>");
  });

  it("redirects the slash-less form to the trailing-slash form", async () => {
    const { id, base } = await setup({ "index.html": "x" });
    const res = await fetch(`${base}/artifacts/${id}`, { redirect: "manual" });
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe(`/artifacts/${id}/`);
  });

  it("serves nested asset files verbatim with their own mime types", async () => {
    const { id, base } = await setup({
      "index.html": "x",
      "assets/app.js": "console.log(1)",
    });
    const res = await fetch(`${base}/artifacts/${id}/assets/app.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    expect(await res.text()).toBe("console.log(1)");
  });

  it("404s for unknown ids, missing files, and traversal attempts", async () => {
    const { id, base } = await setup({ "index.html": "x" });
    expect((await fetch(`${base}/artifacts/art_missing/`)).status).toBe(404);
    expect((await fetch(`${base}/artifacts/${id}/gone.js`)).status).toBe(404);
    expect((await fetch(`${base}/artifacts/${id}/..%2f..%2fetc`)).status).toBe(404);
  });

  it("reflects updates at the same URL immediately", async () => {
    const { id, base } = await setup({ "index.html": "v1" });
    expect(await (await fetch(`${base}/artifacts/${id}/`)).text()).toBe("v1");
    const store = new PublishStore();
    await store.update(id, { files: { "index.html": "v2" } });
    expect(await (await fetch(`${base}/artifacts/${id}/`)).text()).toBe("v2");
  });
});

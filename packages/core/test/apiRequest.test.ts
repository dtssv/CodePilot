// api_request + code_mode fetch(): raw HTTP composition — envelope shape,
// method/body control, redirect posture, URL hygiene, SSRF guards, and the
// script-facing ergonomics in both runtimes. Tests run a real local server
// with webFetch.allowLocal opened (the production escape hatch).

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { apiRequestTool } from "@codepilot/tools/api_request.js";
import { makeCodeModeTool } from "@codepilot/subagent/code_mode.js";
import type { ToolContext } from "@codepilot/toolkernel/types.js";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";

let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === "/json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ hello: "world", n: 7 }));
    } else if (req.url === "/echo") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ method: req.method, body }));
      });
    } else if (req.url === "/hop") {
      res.writeHead(302, { location: "/json" });
      res.end();
    } else if (req.url === "/away") {
      res.writeHead(302, { location: "http://127.0.0.1:1/offhost" });
      res.end();
    } else if (req.url === "/bin") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(Buffer.from([0, 1, 2, 255]));
    } else {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("nope");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

function realTmpdir(): string {
  return realpathSync(tmpdir());
}

function makeCtx(cwd: string, runtime?: "vm" | "subprocess"): ToolContext {
  return {
    cwd,
    signal: undefined,
    sandbox: resolveSandbox(
      { mode: "workspace-write", fallback: "allow-unsandboxed" },
      cwd,
    ),
    async artifact() {
      return "art_x";
    },
    async readArtifact() {
      return "";
    },
    config: {
      model: "test-model",
      webFetch: { allowLocal: true },
      ...(runtime ? { codeMode: { runtime } } : {}),
    },
  } as unknown as ToolContext;
}

describe("api_request tool", () => {
  it("GETs a JSON endpoint into the envelope shape", async () => {
    const cwd = mkdtempSync(join(realTmpdir(), "ar-"));
    try {
      const r = await apiRequestTool.execute({ url: `${base}/json` }, makeCtx(cwd));
      expect(r.isError).toBeFalsy();
      const env = JSON.parse(r.content);
      expect(env.status).toBe(200);
      expect(env.headers["content-type"]).toContain("application/json");
      expect(JSON.parse(env.bodyText)).toEqual({ hello: "world", n: 7 });
      expect(env.truncated).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("POSTs a body and reads it back", async () => {
    const cwd = mkdtempSync(join(realTmpdir(), "ar-"));
    try {
      const r = await apiRequestTool.execute(
        { url: `${base}/echo`, method: "POST", body: "payload-42" },
        makeCtx(cwd),
      );
      const env = JSON.parse(r.content);
      expect(JSON.parse(env.bodyText)).toEqual({ method: "POST", body: "payload-42" });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("refuses non-http protocols and credentialed URLs", async () => {
    const cwd = mkdtempSync(join(realTmpdir(), "ar-"));
    try {
      const a = await apiRequestTool.execute({ url: "file:///etc/passwd" }, makeCtx(cwd));
      expect(a.isError).toBe(true);
      expect(a.content).toContain("http(s)");
      const b = await apiRequestTool.execute({ url: "http://user:pw@example.com/" }, makeCtx(cwd));
      expect(b.isError).toBe(true);
      expect(b.content).toContain("credentials");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("follows same-host redirects and refuses cross-host ones under approval", async () => {
    const cwd = mkdtempSync(join(realTmpdir(), "ar-"));
    try {
      const same = await apiRequestTool.execute({ url: `${base}/hop` }, makeCtx(cwd));
      const env = JSON.parse(same.content);
      expect(env.status).toBe(200);
      expect(env.redirected).toBe(true);
      const away = await apiRequestTool.execute({ url: `${base}/away` }, makeCtx(cwd));
      expect(away.isError).toBe(true);
      // cross-host redirecting to a dead port: either the refusal notice or a
      // connect failure — never a silent follow.
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("binary bodies ride base64", async () => {
    const cwd = mkdtempSync(join(realTmpdir(), "ar-"));
    try {
      const r = await apiRequestTool.execute({ url: `${base}/bin` }, makeCtx(cwd));
      const env = JSON.parse(r.content);
      expect(env.bodyText).toBeNull();
      expect(Buffer.from(env.bodyBase64, "base64")).toEqual(Buffer.from([0, 1, 2, 255]));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("networkTarget classifies writes as POST weight", async () => {
    const get = apiRequestTool.networkTarget?.({ url: "http://a.dev/x" }, undefined);
    expect(get?.method).toBe("GET");
    const post = apiRequestTool.networkTarget?.({ url: "http://a.dev/x", body: "{}" }, undefined);
    expect(post?.method).toBe("POST");
    const del = apiRequestTool.networkTarget?.({ url: "http://a.dev/x", method: "DELETE" }, undefined);
    expect(del?.method).toBe("POST");
  });

  it("private destinations refuse without the escape hatch", async () => {
    const cwd = mkdtempSync(join(realTmpdir(), "ar-"));
    try {
      const ctx = makeCtx(cwd);
      // strip the local escape hatch — production posture
      (ctx.config as { webFetch?: object }).webFetch = undefined;
      const r = await apiRequestTool.execute({ url: `${base}/json` }, ctx);
      expect(r.isError).toBe(true);
      expect(r.content).toContain("allowLocal");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

for (const runtime of ["vm", "subprocess"] as const) {
  describe(`code_mode fetch() (${runtime} runtime)`, () => {
    it("scripts compose JSON APIs end to end", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "ar-"));
      try {
        const tool = makeCodeModeTool();
        const r = await tool.execute(
          {
            code:
              `const res = await fetch("${base}/json");` +
              'const data = JSON.parse(res.bodyText);' +
              'return res.ok + ":" + res.status + ":" + data.n;',
          },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBeFalsy();
        expect(r.content).toContain("true:200:7");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("POST composition with headers flows through init", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "ar-"));
      try {
        const tool = makeCodeModeTool();
        const r = await tool.execute(
          {
            code:
              `const res = await fetch("${base}/echo", { method: "POST", body: "x9" });` +
              'const echo = JSON.parse(res.bodyText);' +
              'return echo.method + "/" + echo.body;',
          },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBeFalsy();
        expect(r.content).toContain("POST/x9");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);

    it("unknown init keys reject loudly", async () => {
      const cwd = mkdtempSync(join(realTmpdir(), "ar-"));
      try {
        const tool = makeCodeModeTool();
        const r = await tool.execute(
          { code: `return await fetch("${base}/json", { mode: "cors" });` },
          makeCtx(cwd, runtime),
        );
        expect(r.isError).toBe(true);
        expect(r.content).toContain('unsupported init key "mode"');
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 30000);
  });
}

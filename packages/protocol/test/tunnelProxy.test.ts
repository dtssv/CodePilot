// The browser tunnel proxy is a token-authenticated forward proxy embedded in
// the daemon's HTTP server: a desktop client's visible browser points at it so
// page traffic leaves from the daemon host's network — `localhost` in the
// browser means the daemon's localhost. These tests drive real sockets end to
// end: no part of the proxy path is mocked.

import { createServer, type Server } from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createTunnelProxy } from "../src/tunnelProxy.js";

const servers: Server[] = [];
const sockets: Socket[] = [];

afterEach(() => {
  for (const s of servers) s.close();
  for (const s of sockets) s.destroy();
  servers.length = 0;
  sockets.length = 0;
});

const TOKEN = "test-daemon-token";
const AUTH = `Basic ${Buffer.from(`codepilot:${TOKEN}`).toString("base64")}`;

/** A proxy wired exactly as the daemon wires it: 'connect' for CONNECT,
 * absolute-URI detection inside the normal request handler. */
async function startProxyServer(): Promise<{ port: number }> {
  const proxy = createTunnelProxy({ token: TOKEN });
  const server = createServer((req, res) => {
    if (proxy.handleProxyRequest(req, res)) return;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("daemon-surface");
  });
  server.on("connect", (req, socket, head) => proxy.handleConnect(req, socket, head));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return { port: address.port };
}

/** The upstream target the proxy must reach on the daemon host's behalf. */
async function startTargetServer(): Promise<{ port: number; seen: string[] }> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url} proxy-auth=${req.headers["proxy-authorization"] ?? "none"}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return { port: address.port, seen };
}

function rawSocket(port: number): Socket {
  const socket = netConnect(port, "127.0.0.1");
  sockets.push(socket);
  return socket;
}

function readUntilClose(socket: Socket, ms = 2000): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString();
    });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
    setTimeout(() => resolve(data), ms);
  });
}

describe("tunnel proxy authentication", () => {
  it("rejects CONNECT without credentials with a 407 challenge", async () => {
    const { port } = await startProxyServer();
    const target = await startTargetServer();
    const socket = rawSocket(port);
    socket.write(`CONNECT 127.0.0.1:${target.port} HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\n\r\n`);
    const response = await readUntilClose(socket, 1000);
    expect(response).toContain("407");
    expect(response.toLowerCase()).toContain("proxy-authenticate");
  });

  it("rejects CONNECT with a wrong token", async () => {
    const { port } = await startProxyServer();
    const target = await startTargetServer();
    const socket = rawSocket(port);
    const bad = `Basic ${Buffer.from("codepilot:wrong").toString("base64")}`;
    socket.write(`CONNECT 127.0.0.1:${target.port} HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nProxy-Authorization: ${bad}\r\n\r\n`);
    const response = await readUntilClose(socket, 1000);
    expect(response).toContain("407");
  });

  it("never forwards the proxy-authorization header upstream", async () => {
    const { port } = await startProxyServer();
    const target = await startTargetServer();
    const socket = rawSocket(port);
    socket.write(
      `GET http://127.0.0.1:${target.port}/path?q=1 HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nProxy-Authorization: ${AUTH}\r\nConnection: close\r\n\r\n`,
    );
    const response = await readUntilClose(socket);
    expect(response).toContain('"ok":true');
    expect(target.seen.length).toBeGreaterThan(0);
    expect(target.seen[0]).toContain("proxy-auth=none");
  });
});

describe("tunnel proxy CONNECT tunneling", () => {
  it("tunnels a raw byte stream to the target after a 200", async () => {
    const { port } = await startProxyServer();
    const target = await startTargetServer();
    const socket = rawSocket(port);
    socket.write(
      `CONNECT 127.0.0.1:${target.port} HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nProxy-Authorization: ${AUTH}\r\n\r\n`,
    );
    // Once the tunnel is established the bytes flow raw in both directions —
    // this is how HTTPS traffic crosses the proxy without terminating TLS.
    let established = "";
    await new Promise<void>((resolve) => {
      socket.on("data", function onData(chunk) {
        established += chunk.toString();
        if (established.includes("\r\n\r\n")) {
          socket.off("data", onData);
          resolve();
        }
      });
    });
    expect(established).toContain("200");
    socket.write(`GET /tunneled HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    const rest = await readUntilClose(socket);
    expect(rest).toContain('"path":"/tunneled"');
  });

  it("refuses malformed CONNECT targets without crashing", async () => {
    const { port } = await startProxyServer();
    const socket = rawSocket(port);
    socket.write(`CONNECT not-a-host-port HTTP/1.1\r\nHost: x\r\nProxy-Authorization: ${AUTH}\r\n\r\n`);
    const response = await readUntilClose(socket, 1000);
    expect(response).toMatch(/40[04]/);
  });
});

describe("tunnel proxy plain-HTTP forwarding", () => {
  it("forwards absolute-URI GET requests and rewrites to origin form", async () => {
    const { port } = await startProxyServer();
    const target = await startTargetServer();
    const socket = rawSocket(port);
    socket.write(
      `GET http://127.0.0.1:${target.port}/api/data?token=secret HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nProxy-Authorization: ${AUTH}\r\nConnection: close\r\n\r\n`,
    );
    const response = await readUntilClose(socket);
    expect(response).toContain('"ok":true');
    // The origin server sees origin-form, not the absolute URI.
    expect(target.seen[0]).toContain("GET /api/data?token=secret");
  });

  it("requires auth for plain-HTTP forwarding too", async () => {
    const { port } = await startProxyServer();
    const target = await startTargetServer();
    const socket = rawSocket(port);
    socket.write(`GET http://127.0.0.1:${target.port}/x HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nConnection: close\r\n\r\n`);
    const response = await readUntilClose(socket, 1000);
    expect(response).toContain("407");
  });

  it("passes origin-form requests through to the daemon surface untouched", async () => {
    const { port } = await startProxyServer();
    const socket = rawSocket(port);
    socket.write(`GET /api/normal HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    const response = await readUntilClose(socket);
    expect(response).toContain("daemon-surface");
  });
});

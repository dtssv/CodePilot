// Wiring evidence: startWebSocketServer embeds the tunnel proxy on the same
// listener when configured, so a browser pointed at the daemon address — the
// same address it already reaches for the websocket — tunnels without any
// additional network surface.

import { connect as netConnect, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startWebSocketServer, type WebSocketServerHandle } from "../src/ws.js";

const handles: WebSocketServerHandle[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets.length = 0;
  for (const h of handles) await h.close();
  handles.length = 0;
});

function readFirst(socket: Socket, ms = 1500): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString();
      if (data.includes("\r\n\r\n")) resolve(data);
    });
    setTimeout(() => resolve(data), ms);
  });
}

describe("websocket server tunnel wiring", () => {
  it("CONNECT on the shared listener tunnels when browserTunnel is set", async () => {
    const handle = await startWebSocketServer({
      defaultCwd: "/tmp",
      port: 0,
      browserTunnel: true,
    });
    handles.push(handle);
    const auth = `Basic ${Buffer.from(`codepilot:${handle.token}`).toString("base64")}`;
    const socket = netConnect(handle.port, "127.0.0.1");
    sockets.push(socket);
    socket.write(`CONNECT 127.0.0.1:9 HTTP/1.1\r\nHost: x\r\nProxy-Authorization: ${auth}\r\n\r\n`);
    const response = await readFirst(socket);
    // Port 9 (discard) is closed on most hosts — a 502 here proves the auth
    // gate passed and the proxy attempted the upstream connection, which is
    // the wiring under test. A 200 would prove the same on hosts running one.
    expect(response).toMatch(/HTTP\/1\.1 (200|502)/);
    expect(response).not.toContain("407");
  });

  it("rejects proxy traffic on the shared listener without the token", async () => {
    const handle = await startWebSocketServer({
      defaultCwd: "/tmp",
      port: 0,
      browserTunnel: true,
    });
    handles.push(handle);
    const socket = netConnect(handle.port, "127.0.0.1");
    sockets.push(socket);
    socket.write("CONNECT 127.0.0.1:9 HTTP/1.1\r\nHost: x\r\n\r\n");
    const response = await readFirst(socket);
    expect(response).toContain("407");
  });

  it("no proxy exists when browserTunnel is unset — CONNECT falls through harmlessly", async () => {
    const handle = await startWebSocketServer({ defaultCwd: "/tmp", port: 0 });
    handles.push(handle);
    const socket = netConnect(handle.port, "127.0.0.1");
    sockets.push(socket);
    socket.write(
      `CONNECT 127.0.0.1:9 HTTP/1.1\r\nHost: x\r\nProxy-Authorization: Basic ${Buffer.from(`codepilot:${handle.token}`).toString("base64")}\r\n\r\n`,
    );
    // With no connect listener the socket hangs open with no response — the
    // honest signal is silence, not a tunnel.
    const response = await readFirst(socket, 800);
    expect(response).not.toContain("200 Connection Established");
  });
});

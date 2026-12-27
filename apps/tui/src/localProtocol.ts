// In-process protocol server so `--local` speaks the same RPC surface as a
// daemon-attached TUI. The UI never writes engine config itself.

import { Peer, type RpcTransport } from "@codepilot/protocol/rpc";
import { registerServer, type ServerHandle } from "@codepilot/protocol";
import type { PermissionMode } from "@codepilot/core";

export function memoryTransportPair(): {
  client: RpcTransport;
  server: RpcTransport;
  close: () => void;
} {
  let open = true;
  const clientBuf: string[] = [];
  const serverBuf: string[] = [];
  let clientWait: ((line: string | null) => void) | undefined;
  let serverWait: ((line: string | null) => void) | undefined;

  const wake = (side: "client" | "server", line: string | null) => {
    if (side === "client") {
      if (clientWait) {
        const resolve = clientWait;
        clientWait = undefined;
        resolve(line);
      } else if (line !== null) clientBuf.push(line);
    } else if (serverWait) {
      const resolve = serverWait;
      serverWait = undefined;
      resolve(line);
    } else if (line !== null) serverBuf.push(line);
  };

  const make = (side: "client" | "server"): RpcTransport => ({
    write: (line) => {
      if (!open) throw new Error("transport closed");
      wake(side === "client" ? "server" : "client", line.replace(/\n$/, ""));
    },
    readLine: () => {
      const buf = side === "client" ? clientBuf : serverBuf;
      if (buf.length > 0) return Promise.resolve(buf.shift()!);
      if (!open) return Promise.resolve(null);
      return new Promise((resolve) => {
        if (side === "client") clientWait = resolve;
        else serverWait = resolve;
      });
    },
    close: () => {
      open = false;
      wake("client", null);
      wake("server", null);
    },
  });

  return {
    client: make("client"),
    server: make("server"),
    close: () => {
      open = false;
      wake("client", null);
      wake("server", null);
    },
  };
}

export async function startLocalProtocol(opts: {
  cwd: string;
  permissionMode?: PermissionMode;
  configProfile?: string;
  configPatch?: Record<string, unknown>;
}): Promise<{
  openClient: () => Promise<{
    transport: RpcTransport;
    socket: { close(): void };
  }>;
  close: () => Promise<void>;
}> {
  const pair = memoryTransportPair();
  const server = new Peer({ transport: pair.server });
  const handle: ServerHandle = registerServer(server, {
    defaultCwd: opts.cwd,
    defaultPermissionMode: opts.permissionMode,
    configProfile: opts.configProfile,
    configPatch: opts.configPatch,
  });
  return {
    openClient: async () => ({
      transport: pair.client,
      socket: { close: () => pair.close() },
    }),
    close: async () => {
      await handle.dispose();
      await server.close();
      pair.close();
    },
  };
}

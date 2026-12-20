// Browser tunnel activation: decide whether the visible browser's egress must
// follow the daemon, and hand the coordinates to the desktop bridge when it
// must. Pure topology logic, no framework — the browser shares the daemon's
// network position only when they are on different machines.

export interface TunnelEndpoint {
  url: string;
  token: string;
}

export interface TunnelDesktopBridge {
  configureBrowserTunnel(config: {
    partition: string;
    proxyHost: string;
    proxyPort: number;
    token: string;
  }): Promise<boolean>;
}

export type TunnelOutcome =
  | "configured"
  | "loopback"
  | "no-endpoint"
  | "no-bridge"
  | "refused"
  | "unparseable";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export async function maybeConfigureBrowserTunnel(deps: {
  desktop: TunnelDesktopBridge | undefined;
  endpoint: TunnelEndpoint | undefined;
  partition: string;
}): Promise<TunnelOutcome> {
  if (!deps.desktop) return "no-bridge";
  if (!deps.endpoint) return "no-endpoint";
  let parsed: URL;
  try {
    parsed = new URL(deps.endpoint.url);
  } catch {
    return "unparseable";
  }
  if (LOOPBACK_HOSTS.has(parsed.hostname)) return "loopback";
  const port = parsed.port === "" ? (parsed.protocol === "wss:" ? 443 : 80) : Number(parsed.port);
  const configured = await deps.desktop.configureBrowserTunnel({
    partition: deps.partition,
    proxyHost: parsed.hostname,
    proxyPort: port,
    token: deps.endpoint.token,
  });
  return configured ? "configured" : "refused";
}

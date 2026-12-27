// Connect-time DNS validation shared by the host-side fetch tool and the
// egress proxy: every resolution the socket layer performs is checked against
// the private-IP blocklist, so a hostname whose answers flip between preflight
// and connect (or simply points at internal space) fails closed at connect
// time rather than reaching the target.

import { lookup as dnsLookupCb } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { isBlockedDestinationIp, isLiteralIpHost } from "./privateIp.js";

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string, family: number) => void;
type LookupAllCallback = (err: NodeJS.ErrnoException | null, addresses: { address: string; family: number }[]) => void;

/** Any blocked address poisons the whole answer set — legitimate public hosts
 * never round-robin into private space, while an attacker depends on the
 * private answer being used. */
export function makeValidatingLookup(allowLocal: boolean, baseLookup: typeof dnsLookupCb | undefined = dnsLookupCb): typeof dnsLookupCb {
  const validating = (hostname: string, options: unknown, callback: unknown): void => {
    const opts = (options ?? {}) as { all?: boolean | undefined };
    const cb = callback as LookupCallback & LookupAllCallback;
    (baseLookup ?? dnsLookupCb)(
      hostname,
      { ...(options as object), all: true } as never,
      ((err: NodeJS.ErrnoException | null, addresses: { address: string; family: number }[]) => {
        if (err) {
          (cb as LookupAllCallback)(err, []);
          return;
        }
        if (!allowLocal) {
          const hit = addresses.find((a) => isBlockedDestinationIp(a.address));
          if (hit) {
            const refusal = new Error(`refusing local/private address ${hit.address} for host "${hostname}"`) as NodeJS.ErrnoException;
            refusal.code = "ENOTFOUND";
            (cb as LookupAllCallback)(refusal, []);
            return;
          }
        }
        if (opts.all) {
          (cb as LookupAllCallback)(null, addresses);
        } else {
          const first = addresses[0];
          if (!first) {
            const enoent = new Error(`no addresses for host "${hostname}"`) as NodeJS.ErrnoException;
            enoent.code = "ENOTFOUND";
            (cb as LookupCallback)(enoent, "", 0);
            return;
          }
          (cb as LookupCallback)(null, first.address, first.family);
        }
      }) as never,
    );
  };
  return validating as typeof dnsLookupCb;
}

type DnsLookupAll = (hostname: string, options: { all: true }) => Promise<Array<{ address: string; family: number }>>;

/** Preflight SSRF gate: literal private IPs and hostnames that currently
 * resolve into blocked space are refused before a browser or fetch leaves
 * the process. Connect-time lookup still re-validates so a later flip
 * cannot sneak a private answer through. */
export async function privateDestinationGate(url: string, allowLocal: boolean, lookup: DnsLookupAll = dnsLookup as DnsLookupAll): Promise<string | undefined> {
  if (allowLocal) return undefined;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return `invalid URL: ${url}`;
  }
  if (!host) return `invalid URL host: ${url}`;
  const bare = host.replace(/^\[|\]$/g, "");
  if (bare.toLowerCase() === "localhost" || bare.toLowerCase().endsWith(".local")) {
    return `refusing local/private host "${host}"`;
  }
  if (isLiteralIpHost(bare)) {
    if (isBlockedDestinationIp(bare)) return `refusing local/private IP "${bare}"`;
    return undefined;
  }
  try {
    const addrs = await lookup(bare, { all: true });
    for (const a of addrs) {
      if (isBlockedDestinationIp(a.address)) {
        return `refusing local/private address ${a.address} for host "${host}"`;
      }
    }
  } catch {
    // A name that does not resolve is not a confirmed private destination;
    // the subsequent connect fails on its own. Blocking here would also
    // reject fixture hosts that never leave the test double.
    return undefined;
  }
  return undefined;
}

// Connect-time DNS validation shared by the host-side fetch tool and the
// egress proxy: every resolution the socket layer performs is checked against
// the private-IP blocklist, so a hostname whose answers flip between preflight
// and connect (or simply points at internal space) fails closed at connect
// time rather than reaching the target.

import { lookup as dnsLookupCb } from "node:dns";
import { isBlockedDestinationIp } from "../tools/privateIp.js";

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string, family: number) => void;
type LookupAllCallback = (err: NodeJS.ErrnoException | null, addresses: { address: string; family: number }[]) => void;

/** Any blocked address poisons the whole answer set — legitimate public hosts
 * never round-robin into private space, while an attacker depends on the
 * private answer being used. */
export function makeValidatingLookup(
  allowLocal: boolean,
  baseLookup: typeof dnsLookupCb | undefined = dnsLookupCb,
): typeof dnsLookupCb {
  const validating = (hostname: string, options: unknown, callback: unknown): void => {
    const opts = (options ?? {}) as { all?: boolean };
    const cb = callback as LookupCallback & LookupAllCallback;
    (baseLookup ?? dnsLookupCb)(hostname, { ...(options as object), all: true } as never, ((err: NodeJS.ErrnoException | null, addresses: { address: string; family: number }[]) => {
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
    }) as never);
  };
  return validating as typeof dnsLookupCb;
}

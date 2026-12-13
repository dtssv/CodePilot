// Compile-time-checked RPC registration: the only sanctioned path for binding
// method names to handlers. `MethodName` keys come from METHOD_PARAM_SCHEMAS,
// so a registration against a non-schema method fails to compile — the drift
// class the coverage ratchet catches at test time is now impossible earlier.

import type { Peer } from "../rpc.js";
import { legacyNamesFor } from "./legacyAliases.js";
import type { METHOD_PARAM_SCHEMAS } from "./wireSchemas.js";

/** Compile-time union of every schema-covered RPC method name — registrations
 * keyed on this type make a drifted method name a compile error. */
type MethodName = keyof typeof METHOD_PARAM_SCHEMAS;

export function registerMethod<P, R>(
  peer: Peer,
  method: MethodName,
  handler: (params: P) => R | Promise<R>,
): void {
  peer.onRequest(method, handler);
  for (const legacy of legacyNamesFor(method)) {
    peer.onRequest(legacy, handler);
  }
}

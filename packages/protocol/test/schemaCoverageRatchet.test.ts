// Schema-coverage ratchet: every registered RPC method should validate its
// params against METHOD_PARAM_SCHEMAS. The gap is burned down only — the
// pinned uncovered count may decrease but never increase, and no schema may
// exist for a method that is not registered (orphans indicate name drift).

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { METHOD_PARAM_SCHEMAS } from "../src/server/wireSchemas.js";

// Registrations were segmented out of server.ts —
// the scan covers the composition shell plus every registration module.
const SCAN_PATHS = [
  "../src/server.ts",
  "../src/server/sessionMethods.ts",
  "../src/server/workspaceMethods.ts",
  "../src/server/ecosystemMethods.ts",
  "../src/server/systemMethods.ts",
].map((rel) => new URL(rel, import.meta.url).pathname);

function registeredMethods(): string[] {
  const src = SCAN_PATHS.map((p) => readFileSync(p, "utf8")).join("\n");
  // Multiline-tolerant: match peer.onRequest<...>("method" allowing nested
  // generics one level deep and arbitrary whitespace/newlines.
  const out = new Set<string>();
  // Both registration forms: raw peer.onRequest (composition shell leftovers)
  // and the compile-time-checked registerMethod helper (all module sites).
  const re = /(?:peer\.on(?:Request|Notification)|registerMethod)</g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    // skip past balanced angle brackets
    let i = m.index + m[0].length;
    let depth = 1;
    while (i < src.length && depth > 0) {
      if (src[i] === "<") depth++;
      else if (src[i] === ">") depth--;
      i++;
    }
    const rest = src.slice(i, i + 200);
    // registerMethod takes `peer` as its first argument; raw onRequest does
    // not — tolerate the optional receiver prefix either way.
    const mm = rest.match(/^\s*\(\s*(?:peer\s*,\s*)?"([^"]+)"/);
    if (mm) out.add(mm[1]);
  }
  return [...out].sort();
}

describe("schema coverage ratchet", () => {
  const methods = registeredMethods();
  const schemaKeys = Object.keys(METHOD_PARAM_SCHEMAS).sort();
  const uncovered = methods.filter((x) => !schemaKeys.includes(x));
  const orphans = schemaKeys.filter((x) => !methods.includes(x));

  it("scan finds the registrations", () => {
    expect(methods.length).toBeGreaterThan(150);
  });

  it("no orphan schemas: every schema key is a registered method", () => {
    expect(orphans).toEqual([]);
  });

  it("full coverage is invariant: zero uncovered methods", () => {
    // Coverage reached 163/163 — the ratchet is closed at zero. Registering a
    // method without a schema entry now fails this test: wire validation is
    // not optional for new RPC surface.
    expect(uncovered).toEqual([]);
  });
});

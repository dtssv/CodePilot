// Schema-coverage ratchet: every registered RPC method should validate its
// params against METHOD_PARAM_SCHEMAS. The gap is burned down only — the
// pinned uncovered count may decrease but never increase, and no schema may
// exist for a method that is not registered (orphans indicate name drift).

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { EVENT_SCHEMAS, METHOD_PARAM_SCHEMAS, METHOD_RESULT_SCHEMAS } from "../src/server/wireSchemas.js";

// Registrations were segmented out of server.ts —
// the scan covers the composition shell plus every registration module.
const SCAN_PATHS = [
  "../src/server.ts",
  "../src/server/sessionMethods.ts",
  "../src/server/workspaceMethods.ts",
  "../src/server/ecosystemMethods.ts",
  "../src/server/systemMethods.ts",
].map((rel) => fileURLToPath(new URL(rel, import.meta.url)));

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

function coreEventTags(): string[] {
  const tags = new Set<string>();
  for (const file of ["events.ts", "eventParts.ts", "usage.ts"]) {
    const src = readFileSync(fileURLToPath(new URL(`../../contracts/src/${file}`, import.meta.url)), "utf8");
    for (const m of src.matchAll(/type: "([a-z_]+)"/g)) tags.add(m[1]!);
  }
  return [...tags].sort();
}

describe("schema coverage ratchet", () => {
  const methods = registeredMethods();
  const schemaKeys = Object.keys(METHOD_PARAM_SCHEMAS).sort();
  const resultKeys = Object.keys(METHOD_RESULT_SCHEMAS).sort();
  const uncovered = methods.filter((x) => !schemaKeys.includes(x));
  const orphans = schemaKeys.filter((x) => !methods.includes(x));
  const missingResults = methods.filter((x) => !resultKeys.includes(x));
  const orphanResults = resultKeys.filter((x) => !methods.includes(x));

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

  it("full response coverage: every registered method has a result schema", () => {
    expect(missingResults).toEqual([]);
    expect(orphanResults).toEqual([]);
  });

  it("covers every core event tag with a concrete object schema", () => {
    const tags = Object.keys(EVENT_SCHEMAS).sort();
    expect(tags).toEqual(coreEventTags());
    for (const [tag, schema] of Object.entries(EVENT_SCHEMAS)) {
      expect(schema._def.typeName, tag).toBe("ZodObject");
      const shape = (schema as unknown as { _def: { shape: () => Record<string, any> } })._def.shape();
      expect(shape.type?._def?.value, tag).toBe(tag);
    }
    for (const [method, schema] of Object.entries(METHOD_RESULT_SCHEMAS)) {
      expect((schema as any)._def.typeName, method).not.toBe("ZodCustom");
    }
  });
});

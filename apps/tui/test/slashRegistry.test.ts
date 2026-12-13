// Registry completeness: the original switch proved exhaustion at compile
// time. After the registry conversion that weight is carried by this test —
// every CommandResult kind in the discriminated union must have a registered
// handler, and no orphan handler may exist for a kind the parser never emits.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { SLASH_HANDLERS } from "../src/ui/app/commandRegistry.js";

function unionKinds(): string[] {
  const src = readFileSync(new URL("../src/ui/commands.ts", import.meta.url), "utf8");
  const kinds = new Set<string>();
  for (const m of src.matchAll(/kind:\s*"([^"]+)"/g)) {
    kinds.add(m[1]!);
  }
  return [...kinds].sort();
}

describe("slash handler registry", () => {
  it("covers every CommandResult kind exactly", () => {
    const kinds = unionKinds();
    const registered = Object.keys(SLASH_HANDLERS).sort();
    const missing = kinds.filter((k) => !registered.includes(k));
    const orphans = registered.filter((k) => !kinds.includes(k));
    expect(missing, `missing handlers for: ${missing.join(", ")}`).toEqual([]);
    expect(orphans, `orphan handlers for: ${orphans.join(", ")}`).toEqual([]);
  });
});

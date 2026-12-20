// The wire validator's event tag set mirrors core's Event union by hand —
// this test makes the mirror self-healing: any core-side union drift fails
// here instead of silently re-widening the wire boundary.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { KNOWN_EVENT_TAGS } from "../src/server/wireValidators.js";

function coreEventTags(): Set<string> {
  const tags = new Set<string>();
  for (const file of ["events.ts", "eventParts.ts", "usage.ts"]) {
    const src = readFileSync(join(__dirname, "../../contracts/src", file), "utf8");
    for (const m of src.matchAll(/type: "([a-z_]+)"/g)) tags.add(m[1]!);
  }
  return tags;
}

describe("event tag mirror", () => {
  it("wire validator covers exactly the core Event union tags", () => {
    const core = coreEventTags();
    const missing = [...core].filter((t) => !KNOWN_EVENT_TAGS.has(t));
    const extra = [...KNOWN_EVENT_TAGS].filter((t) => !core.has(t));
    expect({ missing, extra }).toEqual({ missing: [], extra: [] });
  });
});

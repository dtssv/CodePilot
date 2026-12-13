// Single-coefficient-home invariant: compaction trigger/retention constants
// are defined in geometry.ts only. Other modules may re-export them, but the
// literal definitions must not reappear elsewhere — a second definition is
// how the fold/geometry split-brain the geometry module's header warns about
// would creep back in.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const COMPACTION_DIR = join(__dirname, "..", "..", "context", "src");

const COEFFICIENTS = [
  "DEFAULT_COMPACTION_FRACTION",
  "SOFT_COMPACTION_RATIO",
  "PROVIDER_INPUT_COMPACTION_RATIO",
  "DEFAULT_MAX_TOOL_RESULTS_IN_CONTEXT",
  "KEEP_RECENT_TOKENS_RATIO",
];

describe("compaction coefficients: single home", () => {
  it("coefficient literals are defined only in geometry.ts", () => {
    const offenders: string[] = [];
    for (const file of readdirSync(COMPACTION_DIR)) {
      if (!file.endsWith(".ts") || file === "geometry.ts") continue;
      const text = readFileSync(join(COMPACTION_DIR, file), "utf-8");
      for (const name of COEFFICIENTS) {
        // A definition: `export const NAME =` or `const NAME =` — re-exports
        // (`export { NAME }`) and uses are fine.
        const defRe = new RegExp(`(?:export\\s+)?const\\s+${name}\\s*=`);
        if (defRe.test(text)) offenders.push(`${file}: ${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("geometry.ts actually defines every coefficient (the ratchet's anchor)", () => {
    const text = readFileSync(join(COMPACTION_DIR, "geometry.ts"), "utf-8");
    for (const name of COEFFICIENTS) {
      expect(text).toMatch(new RegExp(`export\\s+const\\s+${name}\\s*=`));
    }
  });
});

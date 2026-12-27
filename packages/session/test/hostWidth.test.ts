import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const { scanHostWidth, MAX_HOST_MEMBERS } = await import("../../../scripts/check-host-width.mjs");

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

describe("host width gate", () => {
  it("session source satisfies the reachable host-width budget", () => {
    const failures = scanHostWidth([resolve(root, "packages/session/src")], root);
    expect(failures).toEqual([]);
  });

  it("a wide grouped interface fails even when its wrapper host declares few direct members", () => {
    const fixture = mkdtempSync(join(tmpdir(), "host-width-test-"));
    try {
      const srcDir = join(fixture, "packages", "fake", "src");
      mkdirSync(srcDir, { recursive: true });
      const groupMembers = Array.from({ length: MAX_HOST_MEMBERS + 1 }, (_, i) => `  g${i}: string;`).join("\n");
      writeFileSync(
        join(srcDir, "grouped.ts"),
        `export interface WideGroup {\n${groupMembers}\n}\nexport interface GroupedHost {\n  id: string;\n  group: WideGroup;\n}\n`,
      );
      const failures = scanHostWidth([srcDir], fixture);
      expect(failures.some((f) => f.includes("WideGroup") || f.includes("GroupedHost"))).toBe(true);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});

import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const script = resolve(root, "scripts/check-host-width.mjs");

describe("host width gate", () => {
  it("session source satisfies the reachable host-width budget (and scanner self-tests pass)", () => {
    // The gate script runs its own wide/narrow fixture self-tests and then
    // scans every package source tree, exiting non-zero on any violation.
    const r = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8", timeout: 60_000 });
    expect(r.status, `${r.stderr}\n${r.stdout}`).toBe(0);
    expect(r.stdout).toContain("host-width gate: clean");
  }, 60_000);
});

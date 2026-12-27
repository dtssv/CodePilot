// Cross-process exclusion for permission rule writes: two agents sharing a
// project config must not silently drop each other's persisted rules.

import { getLocalConfigPath } from "@codepilot/platform/configPaths.js";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listPersistedRules, persistRule } from "../src/persist.js";
import lockfile from "proper-lockfile";
import { afterEach, describe, expect, it } from "vitest";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function freshCwd(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "rulelock-"));
  dirs.push(dir);
  return dir;
}

describe("cross-process rule write lock", () => {
  it("a lock held by another process delays the write until release — never drops it", async () => {
    const cwd = await freshCwd();
    // Seed the config file so the foreign process can hold its lock.
    const configPath = getLocalConfigPath(cwd);
    await import("node:fs/promises").then((fs) => fs.mkdir(join(configPath, ".."), { recursive: true }));
    await writeFile(configPath, "{}\n", "utf-8");
    // The foreign process holds the lock.
    const release = await lockfile.lock(configPath, { realpath: false });

    let settled = false;
    const write = persistRule(cwd, "bash(git *)", "allow", "repo").then((p) => {
      settled = true;
      return p;
    });
    // While the foreign lock is held, the write must not complete.
    await new Promise((r) => setTimeout(r, 300));
    expect(settled).toBe(false);
    await release();
    await write;
    expect(settled).toBe(true);
    const rules = await listPersistedRules(cwd, "repo");
    expect(rules.allow).toContain("bash(git *)");
  }, 15_000);

  it("concurrent same-process writes already serialize — all rules land", async () => {
    const cwd = await freshCwd();
    await Promise.all(Array.from({ length: 12 }, (_, i) => persistRule(cwd, `bash(tool${i} *)`, "allow", "repo")));
    const rules = await listPersistedRules(cwd, "repo");
    for (let i = 0; i < 12; i++) {
      expect(rules.allow).toContain(`bash(tool${i} *)`);
    }
  }, 15_000);
});

// End-to-end across real OS processes: children run the built package, so the
// test needs a prior `pnpm build` — skip cleanly when dist is absent (same
// discipline as the LSP e2e harness).
const distCandidates = [
  join(process.cwd(), "packages", "permissions", "dist", "persist.js"),
  new URL("../../permissions/dist/persist.js", import.meta.url).pathname,
];
const distPath = distCandidates.find((c) => existsSync(c));
const hasDist = distPath !== undefined;

describe("cross-process rule writes (real child processes)", () => {
  it.skipIf(!hasDist)(
    "N concurrent children never lose a rule",
    async () => {
      const cwd = await freshCwd();
      const childSrc = `
      import { persistRule } from ${JSON.stringify(distPath)};
      const [cwd, prefix] = process.argv.slice(1);
      for (let i = 0; i < 5; i++) {
        await persistRule(cwd, \`bash(\${prefix}-\${i} *)\`, "allow", "repo");
      }
    `;

      const CHILDREN = 4;
      const runs = Array.from(
        { length: CHILDREN },
        (_, c) =>
          new Promise<void>((resolve, reject) => {
            const child = spawn(process.execPath, ["--input-type=module", "-e", childSrc, cwd, `w${c}`], {
              stdio: "pipe",
            });
            let err = "";
            child.stderr.on("data", (d) => (err += d));
            child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`child ${c} exit ${code}: ${err}`))));
          }),
      );
      await Promise.all(runs);

      const rules = await listPersistedRules(cwd, "repo");
      for (let c = 0; c < CHILDREN; c++) {
        for (let i = 0; i < 5; i++) {
          expect(rules.allow).toContain(`bash(w${c}-${i} *)`);
        }
      }
    },
    30_000,
  );
});

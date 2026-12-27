import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const leafSetup = fileURLToPath(new URL("./vitest-leaf-setup.mjs", import.meta.url));
const root = fileURLToPath(new URL("..", import.meta.url));
const pkgName = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")).name;
const thresholds = JSON.parse(readFileSync(join(root, "scripts", "coverage-thresholds.json"), "utf8"))[pkgName];
if (!thresholds) throw new Error(`missing coverage thresholds for ${pkgName} in scripts/coverage-thresholds.json`);

// Shared leaf-package test defaults. The `source` condition keeps workspace
// imports on TypeScript sources so a package test cannot silently exercise a
// stale dist artifact; forks give filesystem/env-mutating tests file isolation.
export default defineConfig({
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  test: {
    deps: { inline: [/@codepilot/] },
    include: ["test/**/*.test.ts"],
    environment: "node",
    setupFiles: [leafSetup],
    testTimeout: 20_000,
    pool: "forks",
    poolOptions: {
      forks: {
        minForks: 1,
        maxForks: Number(process.env.CODEPILOT_TEST_FORKS) || 2,
        execArgv: ["--max-old-space-size=1024"],
      },
    },
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov", "json-summary"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.ts", "src/**/*.tsx"],
      exclude: ["src/**/*.test.ts", "src/**/*.test.tsx", "src/**/index.ts", "src/**/*.d.ts", "src/**/generated/**"],
      thresholds,
    },
  },
});

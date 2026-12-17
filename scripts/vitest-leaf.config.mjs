import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const leafSetup = fileURLToPath(new URL("./vitest-leaf-setup.mjs", import.meta.url));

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
  },
});

import { defineConfig } from "vitest/config";

// Opt-in real-browser E2E config: `test/e2e/**` is excluded from the default
// unit config, so CI selects this config explicitly. Missing Chrome/build fails
// loudly when CI is set and skips locally (see the e2e test files).
export default defineConfig({
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  test: {
    deps: { inline: [/@codepilot/] },
    include: ["test/e2e/**/*.test.ts"],
    environment: "node",
    setupFiles: ["./test/setup.ts"],
    testTimeout: 20_000,
  },
});

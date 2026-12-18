import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  test: {
    deps: { inline: [/@codepilot/] },
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
    environment: "node",
    testTimeout: 20_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov", "html", "json-summary"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.test.ts",
        "src/**/index.ts",
        // CLI entrypoints are integration-tested elsewhere; including them
        // zeros out global coverage and fails CI without adding signal.
        "src/cli.ts",
        "src/cli-connect.ts",
      ],
      thresholds: {
        lines: 58,
        functions: 50,
        statements: 58,
        branches: 70,
      },
    },
  },
});

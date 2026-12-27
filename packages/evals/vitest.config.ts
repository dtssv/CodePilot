import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  test: {
    deps: { inline: [/@codepilot/] },
    include: ["test/**/*.test.ts"],
    environment: "node",
    testTimeout: 60_000,
    setupFiles: ["./test/setup.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov", "html", "json-summary"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.test.ts",
        "src/**/index.ts",
        // CLI entrypoint is an integration surface exercised by the eval host
        // itself, not unit tests — same discipline as the protocol package.
        "src/cli.ts",
      ],
      thresholds: {
        lines: 78,
        functions: 74,
        statements: 78,
        branches: 72,
      },
    },
  },
});

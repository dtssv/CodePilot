import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  test: {
    deps: { inline: [/@codepilot/] },
    include: ["test/**/*.test.ts"],
    environment: "node",
    testTimeout: 20_000,
    setupFiles: ["./test/setup.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov", "html", "json-summary"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/index.ts"],
      thresholds: {
        lines: 68,
        functions: 42,
        statements: 68,
        branches: 88,
      },
    },
  },
});

import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  test: {
    deps: { inline: [/@codepilot/] },
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    environment: "node",
    setupFiles: ["./test/setup.ts"],
    testTimeout: 20_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov", "html", "json-summary"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.ts", "src/**/*.tsx"],
      exclude: [
        "src/**/*.test.ts",
        "src/**/*.test.tsx",
        "src/**/index.ts",
      ],
      // Calibrated to a green CI run, where the Ink suites are skipped:
      // lines/statements 29.46, functions 48.71. The per-file ratchet owns
      // upward movement.
      thresholds: {
        lines: 27,
        functions: 46,
        statements: 27,
        branches: 68,
      },
    },
  },
});

import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
  test: {
    deps: {
      inline: [/@codepilot/],
    },
    include: ["test/**/*.test.ts"],
    environment: "node",
    testTimeout: 20_000,
    setupFiles: ["./test/setup.ts"],
    // Run each test file in a forked child process and bound the pool. Several
    // suites spawn real subprocesses/servers (MCP stdio children, the loopback
    // net proxy, bash jobs), so forks isolate those better than worker threads.
    // The CI runners were OOM-killing workers — "Worker exited unexpectedly" from
    // tinypool — because vitest's default fork count = CPU count, and the combined
    // V8 heaps plus the spawned children exceeded the runner's memory ceiling
    // (it surfaced on Node 20 everywhere and Node 22 on ubuntu; Node 22/macOS had
    // just enough headroom). Cap concurrency to 2 and bound each fork's old-space
    // so the peak stays well under the ceiling. The suite runs in ~15s either way.
    // Override with CODEPILOT_TEST_FORKS when a beefier host wants more parallelism.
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
      reporter: ["text", "lcov", "html", "json-summary"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.test.ts",
        "src/**/__mocks__/**",
        "src/**/types.ts",
                "src/**/index.ts",
        // Type-only modules (compile to nothing) and deprecated re-export
        // barrels: measuring them as zero coverage is noise, not signal.
        "src/types/**",
        "src/**/*.d.ts",
                "src/agent/agent-run.ts",
        "src/agent/scheduler.ts",
        "src/agent/agent-types.ts",
        // Child/worker process entries: their behavior is covered by integration
        // tests that spawn them, but v8 coverage cannot attribute execution in
        // the child back to the parent test process.
        "src/plugins/runtimeWorker.ts",
        "src/session/detachedChild.ts",
      ],
      thresholds: {
 // Coverage gate, raised after measurement: the suite actually
 // sits at lines 84 / functions 88 / branches 80 — the old 60% floor was
 // a pre-provider-tests artifact. These carry 4-6 points of headroom for
 // OS/CI variance; the per-file ratchet (scripts/check-coverage-ratchet.mjs)
 // is the precise regression instrument, this is the coarse backstop.
        lines: 78,
        functions: 80,
        statements: 78,
        branches: 75,
      },
    },
  },
});

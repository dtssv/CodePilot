// Mutation records for usage cost arithmetic and compaction trigger geometry.

export default [
  {
    name: "compaction-trigger-loses-exact-boundary",
    file: "packages/context/src/geometry.ts",
    find: "shouldCompact: tokens >= opts.contextWindow,",
    replace: "shouldCompact: tokens > opts.contextWindow,",
    test: "packages/core/test/compaction.test.ts",
    expectFail: "exactly-full window",
  },
  {
    name: "eval-cost-loses-cache-subtraction",
    file: "packages/evals/src/types.ts",
    find: "Math.max(0, usage.inputTokens - cacheRead)",
    replace: "Math.max(0, usage.inputTokens)",
    test: "packages/evals/test/estimateCost.test.ts",
    expectFail: "to be close to",
  },
  {
    name: "eval-cost-clamp-removed",
    file: "packages/evals/src/types.ts",
    find: "Math.max(0, usage.inputTokens - cacheRead)",
    replace: "usage.inputTokens - cacheRead",
    test: "packages/evals/test/estimateCost.test.ts",
    expectFail: "to be close to",
  },
];

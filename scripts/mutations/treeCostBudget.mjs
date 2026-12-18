// Mutation records for tree-shared cost budget enforcement arithmetic.

export default [
  {
    name: "budget-guard-accepts-nonpositive",
    file: "packages/subagent/src/subagentCostLedger.ts",
    find: `return typeof configValue === "number" && configValue > 0 ? configValue : undefined;`,
    replace: `return typeof configValue === "number" ? configValue : undefined;`,
    test: "packages/core/test/subagentCostBudget.test.ts",
    expectFail: "as disabled",
  },
  {
    name: "tree-latch-never-trips",
    file: "packages/subagent/src/subagentCostLedger.ts",
    find: "if (usd >= budgetUsd) exceeded = true;",
    replace: "if (false) exceeded = true;",
    test: "packages/core/test/subagentCostBudget.test.ts",
    expectFail: "latches one-way",
  },
  {
    name: "tree-boundary-becomes-strict",
    file: "packages/subagent/src/subagentCostLedger.ts",
    find: "if (usd >= budgetUsd) exceeded = true;",
    replace: "if (usd > budgetUsd) exceeded = true;",
    test: "packages/core/test/subagentCostBudget.test.ts",
    expectFail: "exact boundary",
  },
  {
    name: "tree-never-fed",
    file: "packages/subagent/src/subagentCostLedger.ts",
    find: "if (priced !== undefined) opts.tree?.track(priced);",
    replace: "if (false) opts.tree?.track(priced);",
    test: "packages/core/test/subagentCostBudget.test.ts",
    expectFail: "feeds the tree",
  },
  {
    name: "tree-exhaustion-never-aborts-run",
    file: "packages/subagent/src/subagentCostLedger.ts",
    find: "const treeTripped = opts.tree?.exceeded === true;",
    replace: "const treeTripped = false;",
    test: "packages/core/test/subagentCostBudget.test.ts",
    expectFail: "tree-only exhaustion",
  },
];

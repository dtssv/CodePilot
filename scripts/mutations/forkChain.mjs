// Mutation records for fork-lineage resolution semantics: parent-prefix
// ordering and chain-stamp invalidation propagation. The depth-cap resource
// guard (`seen.size > 32`) is deliberately not mutated: its behavioral
// difference only materializes beyond 32-deep chains — a resource bound, not
// a semantic the suite should pin.

export default [
  {
    name: "parent-prefix-order-reversed",
    file: "packages/session-store/src/forkChain.ts",
    find: "[...loadSessionEventsSync(dir, parentId, seen), ...events]",
    replace: "[...events, ...loadSessionEventsSync(dir, parentId, seen)]",
    test: "packages/core/test/session/forkLineage.test.ts",
    expectFail: "parent prefix before",
  },
  {
    name: "chain-stamp-max-becomes-min",
    file: "packages/session-store/src/forkChain.ts",
    find: "stamp = Math.max(stamp, forkChainStampSync(dir, parentId, seen));",
    replace: "stamp = Math.min(stamp, forkChainStampSync(dir, parentId, seen));",
    test: "packages/core/test/session/forkLineage.test.ts",
    expectFail: "chain stamp",
  },
];

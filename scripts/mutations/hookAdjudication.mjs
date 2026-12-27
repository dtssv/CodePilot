// Mutation records for the PermissionCheck adjudication chain. The two
// security-load-bearing mechanisms: tier execution order (managed first)
// and the cross-tier strictness floor (a higher-tier deny ends the chain).

export default [
  {
    name: "tier-floor-break-removed",
    file: "packages/hooks/src/hookAdjudication.ts",
    find: "if (denyFloor && tier !== lastTier) {",
    replace: "if (false && denyFloor && tier !== lastTier) {",
    test: "packages/hooks/test/hookAdjudication.test.ts",
    expectFail: "managed deny is final",
  },
  {
    name: "tier-order-reversed",
    file: "packages/hooks/src/hookAdjudication.ts",
    find: 'const TIER_ORDER: HookTier[] = ["managed", "user", "builtin"];',
    replace: 'const TIER_ORDER: HookTier[] = ["builtin", "user", "managed"];',
    test: "packages/hooks/test/hookAdjudication.test.ts",
    expectFail: "managed hooks execute before user hooks",
  },
];

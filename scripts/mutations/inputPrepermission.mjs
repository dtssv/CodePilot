// Mutation records for permission pre-adjudication. The seal-time path
// comparison is the fail-closed heart of the design: without it a precheck
// that adjudicated one path would be adopted for a call sealed against
// another (duplicate-key inputs make this reachable, not theoretical).

export default [
  {
    name: "seal-path-check-disabled",
    file: "packages/agentloop/src/agent-run/executeTurnTools.ts",
    find: "if (precheck && precheck.target === sealedPermissionPrecheckTarget(tool, effectiveInput)) {",
    replace: "if (precheck) {",
    test: "packages/subagent/test/inputPrepermission.test.ts",
    expectFail: "duplicate-key path mismatch discards the precheck",
  },
];

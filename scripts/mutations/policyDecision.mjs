// Curated mutation records for the permission policy decision core. Each
// record corrupts exactly one security-critical semantic; the named test file
// must fail, printing the named assertion context. A passing run means the
// suite would not notice the corruption — a coverage-without-assertion gap.

export default [
  {
    name: "deny-rule-never-fires",
    file: "packages/permissions/src/policyDecision.ts",
    find: 'if (deny) return decide("deny"',
    replace: 'if (deny && false) return decide("deny"',
    test: "packages/core/test/permissionRules.test.ts",
    expectFail: "deny wins over allow and yolo",
  },
  {
    name: "sensitive-write-floor-never-fires",
    file: "packages/permissions/src/policyDecision.ts",
    find: 'if (sensitivePathHit(p, "write", cwd)) {',
    replace: "if (false) {",
    test: "packages/core/test/permissions.test.ts",
    expectFail: "forces ask for a write onto a sensitive system path",
  },
  {
    name: "git-metadata-floor-never-fires",
    file: "packages/permissions/src/policyDecision.ts",
    find: "if (gitMetadataWriteHit(p, cwd)) {",
    replace: "if (false) {",
    test: "packages/core/test/permissions.test.ts",
    expectFail: "forces ask for a direct write under workspace .git",
  },
  {
    name: "ask-rule-never-prompts",
    file: "packages/permissions/src/policyDecision.ts",
    find: 'if (ask) return askAt(`matched ask rule',
    replace: "if (ask && false) return askAt(`matched ask rule",
    test: "packages/core/test/permissionRules.test.ts",
    expectFail: "ask rules force a prompt even when an allow rule would match later",
  },
];

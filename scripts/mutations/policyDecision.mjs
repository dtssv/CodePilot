// Curated mutation records for the permission policy decision core. Each
// record corrupts exactly one security-critical semantic; the named test file
// must fail, printing the named assertion context. A passing run means the
// suite would not notice the corruption — a coverage-without-assertion gap.

export default [
  {
    name: "deny-rule-never-fires",
    file: "packages/permissions/src/policy/rules.ts",
    find: "return rule ? deny(",
    replace: "return rule && false ? deny(",
    test: "packages/kernel/test/permissionRules.test.ts",
    expectFail: "deny wins over allow and yolo",
  },
  {
    name: "sensitive-write-floor-never-fires",
    file: "packages/permissions/src/policy/sensitiveFloor.ts",
    find: 'if (sensitivePathHit(p, "write", cwd)) {',
    replace: "if (false) {",
    test: "packages/session/test/permissions.test.ts",
    expectFail: "forces ask for a write onto a sensitive system path",
  },
  {
    name: "git-metadata-floor-never-fires",
    file: "packages/permissions/src/policy/sensitiveFloor.ts",
    find: "if (gitMetadataWriteHit(p, cwd)) {",
    replace: "if (false) {",
    test: "packages/session/test/permissions.test.ts",
    expectFail: "forces ask for a direct write under workspace .git",
  },
  {
    name: "ask-rule-never-prompts",
    file: "packages/permissions/src/policy/rules.ts",
    find: "if (rule) return ask(",
    replace: "if (rule && false) return ask(",
    test: "packages/kernel/test/permissionRules.test.ts",
    expectFail: "ask rules force a prompt even when an allow rule would match later",
  },
  {
    name: "undecidable-rule-never-asks",
    file: "packages/permissions/src/policy/rules.ts",
    find: "if (!undecided) return undefined;",
    replace: "return undefined;",
    test: "packages/tools/test/bashCommandView.test.ts",
    expectFail: "asks a human when the program is only known at runtime",
  },
];

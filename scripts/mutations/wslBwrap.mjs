// Mutation records for the WSL-dialect failure hint. Each guard exists to
// keep the hint out of ambiguous failures; corrupting one must surface as a
// false-positive assertion failure in the named tests.

export default [
  {
    name: "drive-hint-without-not-found-evidence",
    file: "packages/sandbox/src/denialDetection.ts",
    find: "if (drivesInCommand.length > 0 && /No such file or directory/.test(output)) {",
    replace: "if (drivesInCommand.length > 0) {",
    test: "packages/sandbox/test/sandbox.test.ts",
    expectFail: "requires the not-found signature",
  },
  {
    name: "drive-hint-without-output-confirmation",
    file: "packages/sandbox/src/denialDetection.ts",
    find: "if (outputConfirms) {",
    replace: "if (true) {",
    test: "packages/sandbox/test/sandbox.test.ts",
    expectFail: "requires the output to carry the same drive letter",
  },
  {
    name: "wsl-ro-bind-skips-existence-check",
    file: "packages/sandbox/src/wrap.ts",
    find: "for (const p of policy.protectedSubpaths) {\n    if (existsSync(p)) {",
    replace: "for (const p of policy.protectedSubpaths) {\n    if (true) {",
    test: "packages/sandbox/test/sandbox.test.ts",
    expectFail: "ro-binds only protected subpaths that exist",
  },
];

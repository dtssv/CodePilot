// Mutation records for failure-driven sandbox escalation: who may lift a fence
// the user configured, and which fence a retry lifts.

export default [
  {
    name: "strict-read-auto-approved",
    file: "packages/permissions/src/bashEscalation.ts",
    find: 'when: (f) => f.denialKind === "read",',
    replace: "when: () => false,",
    test: "packages/permissions/test/bashEscalation.test.ts",
    expectFail: "yolo mode asks the human",
  },
  {
    name: "inert-git-globals-not-skipped",
    file: "packages/permissions/src/commandSafety.ts",
    find: "const args = afterInertGitGlobals(argv);",
    replace: "const args = argv;",
    test: "packages/tools/test/bashCommandView.test.ts",
    expectFail: 'allows "git -C sub status"',
  },
];

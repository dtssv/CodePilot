// Mutation records for process-tree termination semantics.

export default [
  {
    name: "group-kill-loses-negative-pid",
    file: "packages/sandbox/src/terminateTree.ts",
    find: "process.kill(-pid, signal);",
    replace: "process.kill(pid, signal);",
    test: "packages/sandbox/test/terminateTree.test.ts",
    expectFail: "expected true to be false",
  },
  {
    name: "win32-taskkill-loses-tree-flag",
    file: "packages/sandbox/src/terminateTree.ts",
    find: '["/pid", String(pid), "/T", "/F"]',
    replace: '["/pid", String(pid), "/F"]',
    test: "packages/sandbox/test/terminateTree.test.ts",
    expectFail: 'expected "spy" to be called with arguments:',
  },
];

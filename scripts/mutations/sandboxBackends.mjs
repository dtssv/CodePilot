// Mutation records for sandbox backend selection and fail-closed wrapping.

export default [
  {
    name: "win32-jobobject-loses-fail-closed",
    file: "packages/sandbox/src/wrap.ts",
    find: "          shell: helper,\n          shellArgs: [\"--\"],\n          sandboxed: false,",
    replace: "          shell: helper,\n          shellArgs: [\"--\"],\n          sandboxed: true,",
    test: "packages/sandbox/test/win32Jobobject.test.ts",
    expectFail: "NEVER claims confinement",
  },
];

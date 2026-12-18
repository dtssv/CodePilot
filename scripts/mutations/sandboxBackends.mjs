// Mutation records for sandbox backend selection and fail-closed wrapping.

export default [
  {
    name: "win32-jobobject-loses-fail-closed",
    file: "packages/sandbox/src/wrap.ts",
    find: "if (helper) {",
    replace: "if (false) {",
    test: "packages/core/test/win32Jobobject.test.ts",
    expectFail: "expect(wrapped.shell).toBe(helper);",
  },
];

// Mutation records for bash command parsing and rule matching semantics.

export default [
  {
    name: "chain-coverage-every-becomes-some",
    file: "packages/permissions/src/commandSafety.ts",
    find: "segments.every((seg) => isReadOnlySegment(seg, extraPrograms))",
    replace: "segments.some((seg) => isReadOnlySegment(seg, extraPrograms))",
    test: "packages/core/test/commandSafety.test.ts",
    expectFail: "rejects cat a && rm b",
  },
  {
    name: "opaque-substitution-treated-safe",
    file: "packages/permissions/src/commandSafety.ts",
    find: "return !opaque && segments.length > 0 && segments.every",
    replace: "return segments.length > 0 && segments.every",
    test: "packages/core/test/commandSafety.test.ts",
    expectFail: "rejects ls $(rm x)",
  },
  {
    name: "glob-loses-end-anchor",
    file: "packages/permissions/src/bashRules.ts",
    find: '    "$";',
    replace: '    "";',
    test: "packages/core/test/permissionRules.test.ts",
    expectFail: "scoped rules",
  },
  {
    name: "prefix-rule-drops-bare-prefix",
    file: "packages/permissions/src/bashRules.ts",
    find: "if (arg === base) return true;",
    replace: "if (false) return true;",
    test: "packages/core/test/permissionRules.test.ts",
    expectFail: "bare prefix itself",
  },
  {
    name: "legacy-regex-loses-word-anchoring",
    file: "packages/permissions/src/bashRules.ts",
    find: 'if (!body.startsWith("^")) body = "^(?:.*\\\\s)?" + body;',
    replace: 'if (!body.startsWith("^")) body = "" + body;',
    test: "packages/core/test/permissionRules.test.ts",
    expectFail: "anchor at start or after whitespace",
  },
];

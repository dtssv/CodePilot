// Mutation records for plugin userConfig resolution. The schema contract is
// the safety boundary between a possibly hand-edited or stale config file and
// the plugin runtime: resolution must be total and forgiving, or a corrupt
// file crashes plugin code at runtime with values of the wrong shape.

export default [
  {
    // Type fidelity is the contract's core promise: a key declared number can
    // never surface as a string. Without the typeof check, a hand-edited file
    // feeds wrongly-shaped values into plugin arithmetic and the runtime
    // crashes deep inside plugin code — exactly what forgiving resolution
    // exists to prevent.
    name: "type-check-dropped",
    file: "packages/plugins/src/userConfig.ts",
    find: "      typeof userValue === field.type &&",
    replace: "      true &&",
    test: "packages/plugins/test/userConfig.test.ts",
    expectFail: "type mismatches fall back to the default",
  },
  {
    // Options are an enum contract: a value outside the declared set is
    // meaningless to the plugin (think a region the plugin never handles).
    // Dropping the membership check leaks invalid strings past the contract.
    name: "options-check-dropped",
    file: "packages/plugins/src/userConfig.ts",
    find: "      (field.options === undefined || (typeof userValue === \"string\" && field.options.includes(userValue)));",
    replace: "      true;",
    test: "packages/plugins/test/userConfig.test.ts",
    expectFail: "a string outside its options falls back to the default",
  },
  {
    // User precedence is the entire point of user-set configuration: when a
    // valid user value exists it must win over the manifest default. Swapping
    // the branches makes user settings silently dead — the plugin always runs
    // on defaults no matter what the user configured.
    name: "user-precedence-inverted",
    file: "packages/plugins/src/userConfig.ts",
    find: "    if (valid) {\n      out[key] = userValue as string | number | boolean;\n    } else if (field.default !== undefined) {\n      out[key] = field.default;\n    }",
    replace: "    if (valid && field.default === undefined) {\n      out[key] = userValue as string | number | boolean;\n    } else if (field.default !== undefined) {\n      out[key] = field.default;\n    }",
    test: "packages/plugins/test/userConfig.test.ts",
    expectFail: "valid user values win over defaults",
  },
];

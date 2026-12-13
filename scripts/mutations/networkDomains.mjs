// Mutation records for network egress approval semantics: domain-pattern
// boundary correctness, path-segment scoping, multi-host coverage, and the
// GET-only pre-approval gate.

export default [
  {
    name: "wildcard-loses-dot-boundary",
    file: "packages/permissions/src/networkDomains.ts",
    find: 'h.endsWith("." + base)',
    replace: "h.endsWith(base)",
    test: "packages/core/test/networkP0b.test.ts",
    expectFail: "host patterns",
  },
  {
    name: "path-prefix-loses-segment-boundary",
    file: "packages/permissions/src/networkDomains.ts",
    find: 'pathname.startsWith(p + "/")',
    replace: "pathname.startsWith(p)",
    test: "packages/core/test/networkP0b.test.ts",
    expectFail: "segment boundary",
  },
  {
    name: "multi-host-allow-every-becomes-some",
    file: "packages/permissions/src/networkDomains.ts",
    find: "hosts.every((host) => firstDomainRuleMatch(rules, toolName, host) !== null)",
    replace: "hosts.some((host) => firstDomainRuleMatch(rules, toolName, host) !== null)",
    test: "packages/core/test/networkP0b.test.ts",
    expectFail: "allow must cover every host",
  },
  {
    name: "preapproval-loses-get-only-gate",
    file: "packages/permissions/src/networkDomains.ts",
    find: 'target.method !== "GET"',
    replace: 'target.method !== ""',
    test: "packages/core/test/networkP0b.test.ts",
    expectFail: "non-GET",
  },
];

// Mutation records for keyless-search fallback semantics: an unparseable or
// unreachable first engine must fall through, never surface as empty results.

export default [
  {
    name: "duckduckgo-unparseable-returns-empty-instead-of-falling-through",
    file: "packages/tools/src/web_search/providers/duckduckgo.ts",
    find: "const hits = parseDuckDuckGoHtml(await res.text());\n    if (hits.length > 0) return hits.slice(0, max);",
    replace: "const hits = parseDuckDuckGoHtml(await res.text());\n    return hits.slice(0, max);",
    test: "packages/tools/test/duckduckgoFallback.test.ts",
    expectFail: "to be greater than 0",
  },
  {
    name: "copilot-expires-at-loses-millis-conversion",
    file: "packages/providers/src/copilot.ts",
    find: "typeof data.expires_at === \"number\" ? data.expires_at * 1000 : now + 25 * 60 * 1000,",
    replace: "typeof data.expires_at === \"number\" ? data.expires_at : now + 25 * 60 * 1000,",
    test: "packages/providers/test/copilotToken.test.ts",
    expectFail: "to be 2000000",
  },
  {
    name: "copilot-loses-inflight-dedup",
    file: "packages/providers/src/copilot.ts",
    find: "    if (this.inflight) {\n      const t = await this.inflight;\n      return t.token;\n    }",
    replace: "",
    test: "packages/providers/test/copilotInflight.test.ts",
    expectFail: "to be 1",
  },
  {
    name: "mcp-install-loses-entry-shape-validation",
    file: "packages/mcp/src/mcpRegistry.ts",
    find: "if (!entry || typeof entry !== \"object\" || Array.isArray(entry)) {",
    replace: "if (false) {",
    test: "packages/mcp/test/mcpRegistryInstall.test.ts",
    expectFail: "must be an object",
  },
];

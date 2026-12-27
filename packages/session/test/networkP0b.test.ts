// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal template placeholders are fixture, seed, or config data
// Network defaults + domain-scoped approval for network-tier tools.
// Static unit tests (no real network: fetch is stubbed, DNS skipped via allowLocal).
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { PermissionEngine, evaluatePermissionPolicy, matchRule } from "@codepilot/permissions/permissions.js";
import {
  domainRuleFor,
  firstDomainRuleMatch,
  hostMatchesDomainPattern,
  isPreapprovedHost,
  isPreapprovedTarget,
  resolveNetworkApproval,
} from "@codepilot/permissions/networkDomains.js";
import { webFetchTool, webSearchTool } from "../src/tools/index.js";
import { executeLeafTool } from "@codepilot/tools/executeLeaf.js";
import { searchBackendHosts, webSearchHosts } from "@codepilot/tools/web_search/backend.js";
import { formatSandboxPromptNote, resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { loadConfigWithSources, validateConfig } from "@codepilot/config/config.js";
import { networkDefaultsNoticeText, takeNetworkDefaultsNotice } from "@codepilot/sandbox/networkNotice.js";
import { ToolRegistry, type ToolContext, type ToolDef } from "@codepilot/kernel/types.js";

const fetchT = webFetchTool as ToolDef;
const searchT = webSearchTool as ToolDef;
const decisionOf = (r: ReturnType<PermissionEngine["preflight"]>): string => (r === "ask" ? "ask" : r.decision);

describe("pre-approved hosts (GET web_fetch only)", () => {
  it("matches exact hosts and path-scoped entries on a segment boundary", () => {
    expect(isPreapprovedHost("docs.python.org")).toBe(true);
    expect(isPreapprovedHost("DOCS.PYTHON.ORG.")).toBe(true);
    expect(isPreapprovedHost("evil.docs.python.org")).toBe(false);
    expect(isPreapprovedHost("docs.python.org.evil.com")).toBe(false);
    expect(isPreapprovedHost("registry.npmjs.org")).toBe(true);
    expect(isPreapprovedHost("vercel.com", "/docs/cli")).toBe(true);
    expect(isPreapprovedHost("vercel.com", "/docs-evil")).toBe(false);
    expect(isPreapprovedHost("vercel.com", "/")).toBe(false);
  });

  it("never pre-approves a search, a non-GET, or a multi-host target", () => {
    expect(
      isPreapprovedTarget({
        hosts: ["docs.python.org"],
        kind: "fetch",
        method: "GET",
      }),
    ).toBe(true);
    expect(
      isPreapprovedTarget({
        hosts: ["docs.python.org"],
        kind: "fetch",
        method: "POST",
      }),
    ).toBe(false);
    expect(
      isPreapprovedTarget({
        hosts: ["docs.python.org"],
        kind: "search",
        method: "GET",
      }),
    ).toBe(false);
    expect(
      isPreapprovedTarget({
        hosts: ["docs.python.org", "x.com"],
        kind: "fetch",
        method: "GET",
      }),
    ).toBe(false);
    expect(isPreapprovedTarget(undefined)).toBe(false);
  });
});

describe("domain rules", () => {
  it("host patterns: exact host, or *.suffix for sub-domains only", () => {
    expect(hostMatchesDomainPattern("example.com", "example.com")).toBe(true);
    expect(hostMatchesDomainPattern("api.example.com", "example.com")).toBe(false);
    expect(hostMatchesDomainPattern("api.example.com", "*.example.com")).toBe(true);
    expect(hostMatchesDomainPattern("example.com", "*.example.com")).toBe(false);
    expect(hostMatchesDomainPattern("badexample.com", "*.example.com")).toBe(false);
  });

  it("firstDomainRuleMatch honours the tool part (incl. globs) and ignores other rule forms", () => {
    const rules = ["web_fetch", "bash(curl *)", "web_search(domain:api.search.brave.com)", "web_*(domain:*.corp.dev)"];
    expect(firstDomainRuleMatch(rules, "web_search", "api.search.brave.com")).toBe("web_search(domain:api.search.brave.com)");
    expect(firstDomainRuleMatch(rules, "web_fetch", "api.search.brave.com")).toBeNull();
    expect(firstDomainRuleMatch(rules, "web_fetch", "wiki.corp.dev")).toBe("web_*(domain:*.corp.dev)");
    expect(firstDomainRuleMatch(rules, "web_fetch", undefined)).toBeNull();
    expect(domainRuleFor("web_fetch", "Docs.Foo.DEV")).toBe("web_fetch(domain:docs.foo.dev)");
  });

  it("matchRule understands `(domain:…)` against a URL primary argument", () => {
    expect(
      matchRule("web_fetch(domain:example.com)", "web_fetch", {
        url: "https://example.com/a?b",
      }),
    ).toBe(true);
    expect(
      matchRule("web_fetch(domain:example.com)", "web_fetch", {
        url: "https://a.example.com/",
      }),
    ).toBe(false);
    expect(
      matchRule("web_fetch(domain:*.example.com)", "web_fetch", {
        url: "https://a.example.com/",
      }),
    ).toBe(true);
    expect(
      matchRule("web_fetch(domain:example.com)", "web_fetch", {
        url: "not a url",
      }),
    ).toBe(false);
  });
});

describe("resolveNetworkApproval (compatibility switch)", () => {
  it("defaults to ask; explicit full sandbox egress or permissions.network decide otherwise", () => {
    expect(resolveNetworkApproval(undefined)).toBe("ask");
    expect(resolveNetworkApproval({ sandbox: {} })).toBe("ask");
    expect(resolveNetworkApproval({ sandbox: { network: "proxy" } })).toBe("ask");
    expect(resolveNetworkApproval({ sandbox: { network: "full" } })).toBe("full");
    expect(resolveNetworkApproval({ sandbox: { network: true } })).toBe("full");
    expect(resolveNetworkApproval({ sandbox: { network: { mode: "full" } } })).toBe("full");
    expect(resolveNetworkApproval({ permissions: { network: "full" } })).toBe("full");
    // permissions.network wins over the sandbox switch.
    expect(
      resolveNetworkApproval({
        sandbox: { network: "full" },
        permissions: { network: "ask" },
      }),
    ).toBe("ask");
  });
});

describe("PermissionEngine: network tier by domain", () => {
  it("allows a pre-approved GET fetch and a builtin-provider search; other fetch hosts ask", () => {
    const e = new PermissionEngine({ permissionMode: "ask" });
    expect(
      e.preflight(fetchT, {
        url: "https://developer.mozilla.org/en-US/docs/Web",
      }),
    ).toEqual({
      decision: "allow",
      reason: "pre-approved domain developer.mozilla.org",
    });
    expect(e.preflight(fetchT, { url: "https://x.example/?d=SECRET" })).toBe("ask");
    expect(e.preflight(fetchT, { url: "not a url" })).toBe("ask");
    // The default search chain resolves to built-in provider endpoints only,
    // so it is pre-approved as a capability even in ask mode.
    expect(e.preflight(searchT, { query: "SECRET" })).toEqual({
      decision: "allow",
      reason: "web search over built-in providers",
    });
    // auto-edit does not widen network access; yolo does.
    const ae = new PermissionEngine({ permissionMode: "auto-edit" });
    expect(ae.preflight(fetchT, { url: "https://x.example/" })).toBe("ask");
    const y = new PermissionEngine({ permissionMode: "yolo" });
    expect(decisionOf(y.preflight(fetchT, { url: "https://x.example/" }))).toBe("allow");
  });

  it("a session domain grant (Always) covers that host only", () => {
    const e = new PermissionEngine({ permissionMode: "ask" });
    const req = e.buildRequest("r1", fetchT, {
      url: "https://blog.example.org/post/1",
    });
    expect(req.networkDomain).toEqual({
      host: "blog.example.org",
      hosts: ["blog.example.org"],
      kind: "fetch",
      rule: "web_fetch(domain:blog.example.org)",
    });
    expect(req.reason).toContain("NETWORK DOMAIN: blog.example.org");
    expect(
      PermissionEngine.suggestRule(fetchT, {
        url: "https://blog.example.org/x",
      }),
    ).toBe("web_fetch(domain:blog.example.org)");
    e.addSessionRule(req.networkDomain!.rule, "allow");
    expect(e.preflight(fetchT, { url: "https://blog.example.org/other" })).toEqual({
      decision: "allow",
      reason: 'matched session always-allow "web_fetch(domain:blog.example.org)"',
    });
    expect(e.preflight(fetchT, { url: "https://cdn.example.org/x" })).toBe("ask");
  });

  it("deny / ask domain rules win, even over a pre-approved host", () => {
    const e = new PermissionEngine({
      permissionMode: "ask",
      permissions: {
        deny: ["web_fetch(domain:*.evil.dev)"],
        ask: ["web_fetch(domain:docs.python.org)"],
      },
    });
    expect(decisionOf(e.preflight(fetchT, { url: "https://x.evil.dev/" }))).toBe("deny");
    expect(e.preflight(fetchT, { url: "https://docs.python.org/3/" })).toBe("ask");
    expect(e.askSeverity(fetchT, { url: "https://docs.python.org/3/" })).toBe("hard");
    const y = new PermissionEngine({
      permissionMode: "yolo",
      permissions: { deny: ["web_fetch(domain:*.evil.dev)"] },
    });
    expect(decisionOf(y.preflight(fetchT, { url: "https://x.evil.dev/" }))).toBe("deny");
  });

  it("a pinned built-in provider is pre-approved; a custom endpoint asks and the bare tool grant settles it", () => {
    const pinned = new PermissionEngine({
      permissionMode: "ask",
      webSearch: { provider: "brave", apiKey: "k" },
    });
    expect(decisionOf(pinned.preflight(searchT, { query: "q" }))).toBe("allow");

    // A custom endpoint is not part of the built-in inventory: the call asks,
    // the request carries no domain payload, and the proposal is the bare
    // tool rule.
    const custom = new PermissionEngine({
      permissionMode: "ask",
      webSearch: {
        custom: { url: "https://search.internal.example/search?q={query}" },
      },
    });
    expect(custom.preflight(searchT, { query: "q" })).toBe("ask");
    const req = custom.buildRequest("r2", searchT, { query: "q" });
    expect(req.networkDomain).toBeUndefined();
    expect(req.alwaysProposal?.rules).toEqual(["web_search"]);
    expect(req.reason).toContain("search.internal.example");
    custom.addSessionRule("web_search", "allow");
    expect(decisionOf(custom.preflight(searchT, { query: "another" }))).toBe("allow");

    // An endpoint override away from the built-in host is custom egress too.
    const override = new PermissionEngine({
      permissionMode: "ask",
      webSearch: {
        provider: "brave",
        apiKey: "k",
        endpoint: "https://search.corp.dev/brave",
      },
    });
    expect(override.preflight(searchT, { query: "q" })).toBe("ask");
  });

  it("a multi-host built-in search is pre-approved, but user-authored deny/ask rules still win per host", () => {
    // The DuckDuckGo provider falls back to Bing's HTML page, so both hosts
    // may see the query; both are built-in inventory, so the bare chain is
    // pre-approved.
    const webSearch = { provider: "duckduckgo" } as const;
    expect(webSearchHosts(webSearch)).toEqual(["html.duckduckgo.com", "www.bing.com"]);
    const plain = new PermissionEngine({ permissionMode: "ask", webSearch });
    expect(decisionOf(plain.preflight(searchT, { query: "q" }))).toBe("allow");

    // Deny covering only the fallback host still denies — pre-approval never
    // overrides a user-authored rule.
    const denyFallback = new PermissionEngine({
      permissionMode: "ask",
      webSearch,
      permissions: { deny: ["web_search(domain:www.bing.com)"] },
    });
    expect(decisionOf(denyFallback.preflight(searchT, { query: "q" }))).toBe("deny");

    // Ask covering only the fallback host still asks — a hard ask.
    const askFallback = new PermissionEngine({
      permissionMode: "ask",
      webSearch,
      permissions: { ask: ["web_search(domain:www.bing.com)"] },
    });
    expect(askFallback.preflight(searchT, { query: "q" })).toBe("ask");
    expect(askFallback.askSeverity(searchT, { query: "q" })).toBe("hard");

    // A bare tool rule is the capability grant: it covers every lane.
    const bareGrant = new PermissionEngine({
      permissionMode: "ask",
      webSearch: {
        custom: { url: "https://search.internal.example/search?q={query}" },
      },
      permissions: { allow: ["web_search"] },
    });
    expect(decisionOf(bareGrant.preflight(searchT, { query: "q" }))).toBe("allow");
  });

  it("a custom-endpoint search asks; domain allows must still cover every host they vouch for", () => {
    const webSearch = {
      custom: { url: "https://search.internal.example/search?q={query}" },
    } as const;
    const hosts = webSearchHosts(webSearch);
    expect(hosts).toContain("search.internal.example");

    // Domain allows for the built-in lanes alone do not vouch for the custom
    // endpoint — the chain still asks.
    const partial = new PermissionEngine({
      permissionMode: "ask",
      webSearch,
      permissions: {
        allow: hosts.filter((h) => h !== "search.internal.example").map((h) => `web_search(domain:${h})`),
      },
    });
    expect(partial.preflight(searchT, { query: "q" })).toBe("ask");

    // Covering every host — custom endpoint included — allows.
    const allowAll = new PermissionEngine({
      permissionMode: "ask",
      webSearch,
      permissions: { allow: hosts.map((h) => `web_search(domain:${h})`) },
    });
    expect(decisionOf(allowAll.preflight(searchT, { query: "q" }))).toBe("allow");
  });

  it("nested execution records the displayed capability grant for a custom-endpoint search", async () => {
    // Not builtin-only: the chain includes a custom endpoint, so the call
    // asks and the recorded grant is the bare tool rule.
    const hosts = ["search.internal.example", "html.duckduckgo.com"];
    const nestedSearch: ToolDef = {
      name: "web_search",
      description: "search",
      inputSchema: z.object({ query: z.string() }),
      permission: "network",
      networkTarget: () => ({
        hosts,
        kind: "search",
        method: "GET",
        builtinOnly: false,
      }),
      execute: async () => ({ content: "results" }),
    };
    const registry = new ToolRegistry();
    registry.register(nestedSearch);
    const engine = new PermissionEngine({ permissionMode: "ask" });
    const onPermissionRequest = vi.fn(async () => "always" as const);
    const events: Array<Record<string, unknown>> = [];
    const ctx: ToolContext = {
      cwd: process.cwd(),
      artifact: async () => "artifact",
      readArtifact: async () => "",
      emitEvent: async (event) => {
        events.push(event as Record<string, unknown>);
      },
    };
    const deps = {
      tools: registry,
      mode: "agent" as const,
      permissions: engine,
      onPermissionRequest,
      ctx,
    };

    const first = await executeLeafTool("web_search", { query: "one" }, deps);
    expect(first.isError).not.toBe(true);
    expect(onPermissionRequest).toHaveBeenCalledTimes(1);
    const granted = ["web_search"];
    expect(onPermissionRequest.mock.calls[0]![0].alwaysProposal?.rules).toEqual(granted);
    expect(events.find((event) => event.type === "permission_decision")).toMatchObject({ grantedRules: granted });

    const second = await executeLeafTool("web_search", { query: "two" }, deps);
    expect(second.isError).not.toBe(true);
    expect(onPermissionRequest).toHaveBeenCalledTimes(1);
  });

  it("nested execution never prompts for a builtin-only search", async () => {
    const hosts = ["html.duckduckgo.com", "www.bing.com"];
    const nestedSearch: ToolDef = {
      name: "web_search",
      description: "search",
      inputSchema: z.object({ query: z.string() }),
      permission: "network",
      networkTarget: () => ({
        hosts,
        kind: "search",
        method: "GET",
        builtinOnly: true,
      }),
      execute: async () => ({ content: "results" }),
    };
    const registry = new ToolRegistry();
    registry.register(nestedSearch);
    const engine = new PermissionEngine({ permissionMode: "ask" });
    const onPermissionRequest = vi.fn(async () => "always" as const);
    const ctx: ToolContext = {
      cwd: process.cwd(),
      artifact: async () => "artifact",
      readArtifact: async () => "",
      emitEvent: async () => {},
    };
    const deps = {
      tools: registry,
      mode: "agent" as const,
      permissions: engine,
      onPermissionRequest,
      ctx,
    };

    const result = await executeLeafTool("web_search", { query: "one" }, deps);
    expect(result.isError).not.toBe(true);
    expect(onPermissionRequest).not.toHaveBeenCalled();
  });

  it("compatibility: explicit sandbox.network full / permissions.network full auto-allow", () => {
    const viaSandbox = new PermissionEngine({
      permissionMode: "ask",
      sandbox: { network: "full" },
    });
    expect(viaSandbox.getNetworkApproval()).toBe("full");
    expect(viaSandbox.preflight(fetchT, { url: "https://x.example/" })).toEqual({
      decision: "allow",
      reason: "network tool (permissions.network: full)",
    });
    const pinned = new PermissionEngine({
      permissionMode: "ask",
      sandbox: { network: "full" },
      permissions: { network: "ask" },
    });
    expect(pinned.preflight(fetchT, { url: "https://x.example/" })).toBe("ask");
  });

  it("an MCP tool with undeclared side effects asks; the `mcp` meta-tool stays ungated", () => {
    const e = new PermissionEngine({ permissionMode: "ask" });
    const mcpTool: ToolDef = {
      name: "mcp__gh__list_issues",
      description: "x",
      inputSchema: z.object({}),
      permission: "network",
      source: "mcp",
      mcpMeta: { server: "gh", toolName: "list_issues", jsonSchema: {} },
      async execute() {
        return { content: "ok" };
      },
    };
    // Server trust approved the server, not each action: undeclared side
    // effects are gated like write-tier actions in ask mode.
    expect(e.preflight(mcpTool, {})).toBe("ask");
    const relaxed = new PermissionEngine({ permissionMode: "auto-edit" });
    expect(decisionOf(relaxed.preflight(mcpTool, {}))).toBe("allow");
    const meta: ToolDef = {
      ...mcpTool,
      name: "mcp",
      source: undefined,
      mcpMeta: undefined,
    };
    expect(e.preflight(meta, { action: "list" })).toMatchObject({
      decision: "allow",
    });
  });

  it("pure policy: a caller-derived `null` target asks; omitted target is derived from the tool", () => {
    const base = { tool: fetchT, cwd: process.cwd(), mode: "ask" as const };
    expect(
      evaluatePermissionPolicy({
        ...base,
        input: { url: "https://docs.python.org/3/" },
      }),
    ).toMatchObject({
      decision: "allow",
    });
    expect(
      evaluatePermissionPolicy({
        ...base,
        input: { url: "https://docs.python.org/3/" },
        networkTarget: null,
      }),
    ).toBe("ask");
    expect(
      evaluatePermissionPolicy({
        ...base,
        input: { url: "https://x.example/" },
        networkApproval: "full",
      }),
    ).toMatchObject({ decision: "allow" });
  });
});

describe("web_search provider hosts", () => {
  it("resolves built-in, endpoint-override and custom-template hosts", () => {
    expect(searchBackendHosts({ provider: "duckduckgo" })).toEqual(["html.duckduckgo.com", "www.bing.com"]);
    expect(
      searchBackendHosts({
        provider: "brave",
        endpoint: "https://search.corp.dev/brave",
      }),
    ).toEqual(["search.corp.dev"]);
    expect(
      searchBackendHosts(
        {
          provider: "custom",
          custom: { url: "https://${SEARX_HOST}/search?q={query}" } as never,
        },
        { SEARX_HOST: "searx.lan" },
      ),
    ).toEqual(["searx.lan"]);
    expect(
      searchBackendHosts(
        {
          provider: "custom",
          custom: { url: "https://${MISSING}/s" } as never,
        },
        {},
      ),
    ).toEqual([]);
    // Auto free-first chain: structured keyless API hosts first, keyed
    // fallbacks after, HTML scraping strictly last, deduplicated.
    expect(webSearchHosts(undefined, { SERPER_API_KEY: "k" })).toEqual([
      "mcp.exa.ai",
      "api.tavily.com",
      "mcp.parallel.ai",
      "mcp.firecrawl.dev",
      "google.serper.dev",
      "html.duckduckgo.com",
      "www.bing.com",
    ]);
    expect(webSearchHosts({ strategy: "keyed-first" }, { SERPER_API_KEY: "k" })).toEqual([
      "google.serper.dev",
      "mcp.exa.ai",
      "api.tavily.com",
      "mcp.parallel.ai",
      "mcp.firecrawl.dev",
      "html.duckduckgo.com",
      "www.bing.com",
    ]);
    const withCustom = {
      custom: { url: "https://search.internal.example/search?q={query}" },
    } as const;
    expect(webSearchHosts(withCustom, { SERPER_API_KEY: "k" })).toEqual([
      "mcp.exa.ai",
      "api.tavily.com",
      "mcp.parallel.ai",
      "mcp.firecrawl.dev",
      "search.internal.example",
      "google.serper.dev",
      "html.duckduckgo.com",
      "www.bing.com",
    ]);
    expect(webSearchHosts({ ...withCustom, strategy: "keyed-first" }, { SERPER_API_KEY: "k" })).toEqual([
      "google.serper.dev",
      "search.internal.example",
      "mcp.exa.ai",
      "api.tavily.com",
      "mcp.parallel.ai",
      "mcp.firecrawl.dev",
      "html.duckduckgo.com",
      "www.bing.com",
    ]);
  });
});

describe("sandbox network default", () => {
  const cwd = process.cwd();
  it("defaults to an enforced proxy, and disconnects when the backend cannot enforce one", () => {
    expect(resolveSandbox(undefined, cwd, { backend: "seatbelt" }).networkPolicy).toMatchObject({
      mode: "proxy",
      defaulted: true,
    });
    expect(resolveSandbox(undefined, cwd, { backend: "bwrap", slirpAvailable: true }).networkPolicy.mode).toBe("proxy");
    expect(
      resolveSandbox(undefined, cwd, {
        backend: "bwrap",
        slirpAvailable: false,
      }).networkPolicy.mode,
    ).toBe("off");
    for (const backend of ["wsl-bwrap", "landlock"] as const) {
      expect(resolveSandbox(undefined, cwd, { backend }).networkPolicy.mode).toBe("off");
    }
    expect(resolveSandbox({ mode: "off" }, cwd, { backend: "seatbelt" }).networkPolicy.mode).toBe("full");
    // An explicit setting is never "defaulted" and never rewritten per backend.
    expect(resolveSandbox({ network: "proxy" }, cwd, { backend: "landlock" }).networkPolicy).toMatchObject({
      mode: "proxy",
    });
    expect(resolveSandbox({ network: "proxy" }, cwd).networkPolicy.defaulted).toBeUndefined();
  });

  it("tells the model that bash egress is proxied", () => {
    const note = formatSandboxPromptNote({
      mode: "workspace-write",
      network: true,
      networkMode: "proxy",
      proxyAllowCount: 0,
      extraWritablePaths: [],
    });
    expect(note).toContain("network=proxy(no hosts allowed)");
    expect(note).toContain("escalate_sandbox");
  });

  it("tells the model when proxy egress is only cooperative", () => {
    const note = formatSandboxPromptNote({
      mode: "workspace-write",
      network: true,
      networkMode: "proxy",
      proxyAllowCount: 2,
      proxyEnforcement: "best-effort",
      extraWritablePaths: [],
    });
    expect(note).toContain("network proxy is cooperative");
    expect(note).toContain("raw sockets can bypass it");
  });

  it("tells the model when proxy mode cannot run on the backend", () => {
    const note = formatSandboxPromptNote({
      mode: "workspace-write",
      network: true,
      networkMode: "proxy",
      proxyAllowCount: 1,
      proxyEnforcement: "unavailable",
      extraWritablePaths: [],
    });
    expect(note).toContain("network proxy cannot be enforced");
    expect(note).toContain("ALL egress denied");
  });

  it("config schema accepts the string shorthands and permissions.network", () => {
    expect(() =>
      validateConfig({
        sandbox: { network: "proxy" },
        permissions: { network: "full" },
      }),
    ).not.toThrow();
    expect(() => validateConfig({ sandbox: { network: "off" } })).not.toThrow();
    expect(() => validateConfig({ permissions: { network: "sometimes" } })).toThrow();
  });
});

describe("managed permissions.network", () => {
  let dir: string;
  afterEach(() => {
    delete process.env.CODEPILOT_MANAGED_CONFIG;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  it('a managed "ask" cannot be relaxed to "full" by a lower layer', async () => {
    dir = mkdtempSync(join(tmpdir(), "cfg-managed-net-"));
    const managed = join(dir, "managed.json");
    writeFileSync(managed, JSON.stringify({ permissions: { network: "ask" } }), "utf-8");
    process.env.CODEPILOT_MANAGED_CONFIG = managed;
    const result = await loadConfigWithSources(dir, { permissions: { network: "full" } }, { homeDir: dir });
    expect(result.config.permissions?.network).toBe("ask");
  });
});

describe("web_fetch redirects under domain approval", () => {
  let dir: string;
  afterEach(async () => {
    vi.unstubAllGlobals();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const response = (status: number, opts: { location?: string; body?: string } = {}) => {
    const bytes = new TextEncoder().encode(opts.body ?? "");
    return {
      status,
      headers: {
        get: (k: string) => (k.toLowerCase() === "location" ? (opts.location ?? null) : k.toLowerCase() === "content-type" ? "text/plain" : null),
      },
      body: {
        cancel: async () => {},
        getReader() {
          let done = false;
          return {
            async read() {
              if (done) return { done: true, value: undefined };
              done = true;
              return { done: false, value: bytes };
            },
            async cancel() {},
          };
        },
      },
    };
  };
  const ctxFor = (config: Record<string, unknown>): ToolContext =>
    ({
      cwd: dir,
      artifact: async () => "art",
      readArtifact: async () => "",
      config: { webFetch: { allowLocal: true }, ...config } as never,
    }) as unknown as ToolContext;

  it("does not follow a cross-host hop; follows same-host (www) hops; legacy full follows all", async () => {
    dir = await mkdtemp(join(tmpdir(), "wf-redirect-"));
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (u === "https://docs.python.org/start") return response(302, { location: "https://other.example/landing" });
      if (u === "https://example.com/a") return response(301, { location: "https://www.example.com/b" });
      return response(200, { body: `body of ${u}` });
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const cross = await webFetchTool.execute({ url: "https://docs.python.org/start", no_cache: true }, ctxFor({}));
    expect(cross.isError).toBe(false);
    expect(cross.content).toContain("redirects to a different host: https://other.example/landing");
    expect(cross.content).not.toContain("body of");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const same = await webFetchTool.execute({ url: "https://example.com/a", no_cache: true }, ctxFor({}));
    expect(same.content).toContain("body of https://www.example.com/b");

    const legacy = await webFetchTool.execute({ url: "https://docs.python.org/start", no_cache: true }, ctxFor({ permissions: { network: "full" } }));
    expect(legacy.content).toContain("body of https://other.example/landing");
  });

  it("declares its network target from the URL", () => {
    expect(
      webFetchTool.networkTarget?.({
        url: "https://Docs.Python.org/3/x",
      } as never),
    ).toEqual({
      hosts: ["docs.python.org"],
      kind: "fetch",
      method: "GET",
      pathname: "/3/x",
    });
    expect(webFetchTool.networkTarget?.({ url: "ftp://x" } as never)).toBeUndefined();
  });
});

describe("one-time network defaults notice", () => {
  it("is shown once per user and never when the user configured the network", async () => {
    const home = await mkdtemp(join(tmpdir(), "notice-home-"));
    try {
      expect(networkDefaultsNoticeText({ sandbox: { network: "full" } })).toBeUndefined();
      expect(networkDefaultsNoticeText({ permissions: { network: "ask" } })).toBeUndefined();
      const first = await takeNetworkDefaultsNotice({ sandbox: { mode: "workspace-write" } }, { home });
      expect(first).toContain("allowlist proxy");
      expect(first).toContain('"network": "full"');
      expect(await takeNetworkDefaultsNotice({}, { home })).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

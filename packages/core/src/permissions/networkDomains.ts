// Domain-scoped approval for network-tier tools (P0-2b).
//
// `web_fetch` / `web_search` declare the hosts a call will contact
// (`ToolDef.networkTarget`). The permission policy then:
//   - allows a GET `web_fetch` of a pre-approved documentation / registry host;
//   - honours `<tool>(domain:<host>)` deny / ask / allow rules (session
//     "Always" grants and project rules are written in this form);
//   - asks for everything else.
// Modelled on Claude Code's WebFetch permission flow (WebFetchTool.ts
// checkPermissions + preapproved.ts). The pre-approved list is ONLY for the
// in-process GET fetch: the bash egress proxy never inherits it, because a
// POST / upload to some of these hosts (huggingface.co, nuget.org, kaggle.com)
// would be an exfiltration channel.

import type { PermissionRules, SandboxConfig } from "../types.js";

/** What a network-tier call will contact. */
export interface NetworkTarget {
  /** Lower-cased hosts the call contacts. `hosts[0]` is the primary host and
   * the key of the `(domain:…)` rule a grant records. */
  hosts: string[];
  /** `fetch`: a GET of a model-chosen URL. `search`: the query is sent to the
   * configured search provider(s) — never pre-approved, the query itself is
   * data leaving the machine. */
  kind: "fetch" | "search";
  method: "GET" | "POST";
  /** URL path, for path-scoped pre-approved entries. */
  pathname?: string;
}

/** How network-tier tools are approved. `ask` (default): by domain;
 * `full`: legacy behaviour, every web_fetch / web_search auto-allowed. */
export type NetworkApproval = "ask" | "full";

/**
 * Hosts a GET `web_fetch` may read without a prompt: programming-language,
 * framework and tooling documentation plus package-registry pages. Derived
 * from Claude Code's `PREAPPROVED_HOSTS` (vendor-specific entries dropped,
 * package registries added). Exact host match; an entry with a path
 * (`host/prefix`) only covers that path prefix.
 */
export const PREAPPROVED_HOSTS: ReadonlySet<string> = new Set([
  // Protocols
  "modelcontextprotocol.io",

  // Languages
  "docs.python.org",
  "en.cppreference.com",
  "docs.oracle.com",
  "learn.microsoft.com",
  "developer.mozilla.org",
  "go.dev",
  "pkg.go.dev",
  "www.php.net",
  "docs.swift.org",
  "kotlinlang.org",
  "ruby-doc.org",
  "doc.rust-lang.org",
  "www.typescriptlang.org",

  // Web & JavaScript
  "react.dev",
  "angular.io",
  "vuejs.org",
  "nextjs.org",
  "expressjs.com",
  "nodejs.org",
  "bun.sh",
  "jquery.com",
  "getbootstrap.com",
  "tailwindcss.com",
  "d3js.org",
  "threejs.org",
  "redux.js.org",
  "webpack.js.org",
  "jestjs.io",
  "reactrouter.com",
  "vitejs.dev",
  "vitest.dev",

  // Python
  "docs.djangoproject.com",
  "flask.palletsprojects.com",
  "fastapi.tiangolo.com",
  "pandas.pydata.org",
  "numpy.org",
  "www.tensorflow.org",
  "pytorch.org",
  "scikit-learn.org",
  "matplotlib.org",
  "requests.readthedocs.io",
  "jupyter.org",

  // PHP
  "laravel.com",
  "symfony.com",
  "wordpress.org",

  // Java
  "docs.spring.io",
  "hibernate.org",
  "tomcat.apache.org",
  "gradle.org",
  "maven.apache.org",

  // .NET
  "asp.net",
  "dotnet.microsoft.com",
  "nuget.org",
  "blazor.net",

  // Mobile
  "reactnative.dev",
  "docs.flutter.dev",
  "developer.apple.com",
  "developer.android.com",

  // Data / ML
  "keras.io",
  "spark.apache.org",
  "huggingface.co",
  "www.kaggle.com",

  // Databases
  "www.mongodb.com",
  "redis.io",
  "www.postgresql.org",
  "dev.mysql.com",
  "www.sqlite.org",
  "graphql.org",
  "prisma.io",

  // Cloud & DevOps
  "docs.aws.amazon.com",
  "cloud.google.com",
  "kubernetes.io",
  "www.docker.com",
  "docs.docker.com",
  "www.terraform.io",
  "www.ansible.com",
  "vercel.com/docs",
  "docs.netlify.com",
  "devcenter.heroku.com",

  // Testing
  "cypress.io",
  "selenium.dev",
  "playwright.dev",

  // Game development
  "docs.unity.com",
  "docs.unrealengine.com",

  // Tools
  "git-scm.com",
  "nginx.org",
  "httpd.apache.org",

  // Package registries (read-only package pages / metadata over GET)
  "registry.npmjs.org",
  "www.npmjs.com",
  "pypi.org",
  "crates.io",
  "docs.rs",
  "rubygems.org",
  "packagist.org",
  "central.sonatype.com",
  "repo.maven.apache.org",
  "hex.pm",
  "hexdocs.pm",
]);

// Split once: O(1) Set lookups for host-only entries, plus a small per-host
// path-prefix list for path-scoped entries (e.g. "vercel.com/docs").
const { HOSTNAME_ONLY, PATH_PREFIXES } = (() => {
  const hosts = new Set<string>();
  const paths = new Map<string, string[]>();
  for (const entry of PREAPPROVED_HOSTS) {
    const slash = entry.indexOf("/");
    if (slash === -1) {
      hosts.add(entry);
    } else {
      const host = entry.slice(0, slash);
      const path = entry.slice(slash);
      const prefixes = paths.get(host);
      if (prefixes) prefixes.push(path);
      else paths.set(host, [path]);
    }
  }
  return { HOSTNAME_ONLY: hosts, PATH_PREFIXES: paths };
})();

/** Lower-case and drop a trailing dot (`Example.COM.` → `example.com`). */
export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

/** True when `hostname` (+ `pathname`, for path-scoped entries) is pre-approved. */
export function isPreapprovedHost(hostname: string, pathname = "/"): boolean {
  const host = normalizeHost(hostname);
  if (HOSTNAME_ONLY.has(host)) return true;
  const prefixes = PATH_PREFIXES.get(host);
  if (prefixes) {
    for (const p of prefixes) {
      // Segment boundary: "/docs" must not match "/docs-evil".
      if (pathname === p || pathname.startsWith(p + "/")) return true;
    }
  }
  return false;
}

/** Pre-approval applies only to a single-host GET fetch, never to a search
 * (the query is user data) or to any other method. */
export function isPreapprovedTarget(target: NetworkTarget | undefined): boolean {
  if (!target || target.kind !== "fetch" || target.method !== "GET") return false;
  if (target.hosts.length !== 1) return false;
  return isPreapprovedHost(target.hosts[0]!, target.pathname ?? "/");
}

/** `example.com` matches that host only; `*.example.com` matches any
 * sub-domain (not the apex). Case-insensitive. */
export function hostMatchesDomainPattern(host: string, pattern: string): boolean {
  const h = normalizeHost(host);
  const p = normalizeHost(pattern);
  if (!h || !p) return false;
  if (p.startsWith("*.")) {
    const base = p.slice(2);
    return base.length > 0 && h.endsWith("." + base);
  }
  return h === p;
}

/** The rule a domain grant records, e.g. `web_fetch(domain:docs.foo.dev)`. */
export function domainRuleFor(toolName: string, host: string): string {
  return `${toolName}(domain:${normalizeHost(host)})`;
}

const DOMAIN_RULE_RE = /^([A-Za-z0-9_*-]+)\(\s*domain:([^)\s]+)\s*\)$/;

function toolNameMatches(pattern: string, toolName: string): boolean {
  if (pattern === toolName) return true;
  if (!pattern.includes("*")) return false;
  const re = "^" + pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$";
  return new RegExp(re).test(toolName);
}

/** First `<tool>(domain:<pattern>)` rule whose tool part matches `toolName`
 * and whose pattern covers `host`; null when none (or no host). */
export function firstDomainRuleMatch(
  rules: readonly string[],
  toolName: string,
  host: string | undefined,
): string | null {
  if (!host) return null;
  for (const rule of rules) {
    const m = DOMAIN_RULE_RE.exec(rule.trim());
    if (!m) continue;
    if (!toolNameMatches(m[1]!, toolName)) continue;
    if (hostMatchesDomainPattern(host, m[2]!)) return rule;
  }
  return null;
}

/** Deny / ask semantics for a multi-host call (e.g. a search with fallback
 * providers): a rule covering ANY contacted host decides. */
export function firstDomainRuleMatchAnyHost(
  rules: readonly string[],
  toolName: string,
  hosts: readonly string[],
): string | null {
  for (const host of hosts) {
    const hit = firstDomainRuleMatch(rules, toolName, host);
    if (hit) return hit;
  }
  return null;
}

/** Allow semantics for a multi-host call: EVERY contacted host must be covered
 * by a domain rule — one uncovered host means the call still asks, so a grant
 * for the primary provider can never vouch for its fallbacks. */
export function allHostsCoveredByDomainRules(
  rules: readonly string[],
  toolName: string,
  hosts: readonly string[],
): boolean {
  return (
    hosts.length > 0 &&
    hosts.every((host) => firstDomainRuleMatch(rules, toolName, host) !== null)
  );
}

/** Host of an http(s) URL, or undefined. */
export function urlHost(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    return normalizeHost(u.hostname) || undefined;
  } catch {
    return undefined;
  }
}

/** True when the user explicitly configured full sandbox egress
 * (`true`, `"full"` or `{ mode: "full" }`). An unset value is NOT explicit. */
export function isExplicitFullNetwork(net: SandboxConfig["network"] | undefined): boolean {
  if (net === true || net === "full") return true;
  return typeof net === "object" && net !== null && net.mode === "full";
}

/**
 * Effective approval mode for network-tier tools.
 * - `permissions.network` wins when set (`"ask"` | `"full"`).
 * - Otherwise an explicitly configured full sandbox egress
 *   (`sandbox.network: "full"` / `true` / `{ mode: "full" }`) is the
 *   compatibility switch: it restores the pre-M2 behaviour for web tools too.
 * - Otherwise `"ask"` (domain approval).
 */
export function resolveNetworkApproval(config?: {
  permissions?: Pick<PermissionRules, "network">;
  sandbox?: Pick<SandboxConfig, "network">;
}): NetworkApproval {
  const explicit = config?.permissions?.network;
  if (explicit === "ask" || explicit === "full") return explicit;
  return isExplicitFullNetwork(config?.sandbox?.network) ? "full" : "ask";
}

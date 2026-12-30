// A jail denial is decided from the command and the sandbox policy, not from
// whatever the command printed. Output can repeat a denial string without the
// jail having refused anything.

import { isIP } from "node:net";
import { basename } from "node:path";
import type { ResolvedSandbox, SandboxBackend, SandboxDenialKind, SandboxNetworkWidening } from "@codepilot/contracts/sandbox.js";
import { bashView, bashWritePaths } from "@codepilot/permissions/bashView.js";
import { isReadOnlyCommand } from "@codepilot/permissions/commandSafety.js";
import { assertPathAllowed } from "@codepilot/sandbox/sandbox.js";

/** Raw-socket tools and DNS resolvers cannot go through the loopback HTTP
 * proxy, so widening their egress requires opening the host network for the
 * retry instead of adding a host to the proxy allowlist. */
const RAW_NETWORK_PROGRAMS = new Set([
  "ping",
  "ping4",
  "ping6",
  "nc",
  "ncat",
  "netcat",
  "socat",
  "telnet",
  "traceroute",
  "tracepath",
  "mtr",
  "dig",
  "nslookup",
  "host",
  "drill",
  "whois",
  "ssh",
  "scp",
  "sftp",
]);

/** Commands that always cross the network. */
const DEDICATED_NETWORK_PROGRAMS = new Set([...RAW_NETWORK_PROGRAMS, "curl", "wget"]);

/** Package managers and VCS clients that only use the network for particular
 * subcommands. Treating every non-zero exit from these as a network denial
 * raises escalation prompts for ordinary test/build/status failures. */
const CONDITIONAL_NETWORK_PROGRAMS = new Set([
  "git",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "npx",
  "pip",
  "pip3",
  "cargo",
  "go",
  "gem",
  "bundle",
]);

const NETWORK_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  git: new Set(["fetch", "pull", "push", "clone", "ls-remote", "send-email", "request-pull", "submodule"]),
  npm: new Set([
    "install",
    "i",
    "ci",
    "add",
    "update",
    "upgrade",
    "uninstall",
    "remove",
    "rm",
    "un",
    "publish",
    "unpublish",
    "login",
    "logout",
    "view",
    "info",
    "show",
    "search",
    "find",
    "create",
    "init",
    "exec",
    "dlx",
    "audit",
    "outdated",
    "pack",
  ]),
  pnpm: new Set([
    "install",
    "i",
    "add",
    "update",
    "up",
    "upgrade",
    "remove",
    "rm",
    "uninstall",
    "un",
    "publish",
    "dlx",
    "create",
    "audit",
    "outdated",
    "fetch",
  ]),
  yarn: new Set(["add", "install", "upgrade", "remove", "publish", "npm", "dlx", "create", "info", "search", "audit", "outdated"]),
  bun: new Set(["add", "install", "i", "remove", "rm", "update", "upgrade", "publish", "x", "create", "audit", "outdated"]),
  npx: new Set(),
  pip: new Set(["install", "download", "wheel", "search", "index"]),
  pip3: new Set(["install", "download", "wheel", "search", "index"]),
  cargo: new Set(["fetch", "install", "update", "publish", "login", "search", "add", "remove", "vendor", "generate-lockfile"]),
  go: new Set(["get", "install", "mod"]),
  gem: new Set(["install", "update", "search", "fetch", "push"]),
  bundle: new Set(["install", "update", "add", "remove"]),
};

/** Programs whose normal "nothing matched / differs" result is exit 1; a
 * strict-read non-zero exit alone must not turn them into an escalation. */
const BENIGN_NONZERO_READ_PROGRAMS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "diff", "cmp", "test", "[", "[[", "fd"]);

/** Output signatures of a real network failure. Used to confirm conditional
 * clients (git/npm/cargo/...) whose non-zero exit may be a local test/build
 * failure unrelated to the jail. */
const NETWORK_FAILURE_RE =
  /could not resolve|temporary failure in name resolution|name or service not known|getaddrinfo|enotfound|eai_again|network is unreachable|failed to connect|connection refused|could not connect|unable to access|econnrefused|econnreset|etimedout|proxy|403 forbidden|tunnel connection failed/i;

/** Output signatures of a write blocked by the jail / shell. */
const WRITE_FAILURE_RE =
  /permission denied|operation not permitted|read-only file system|access is denied|access denied|拒绝访问|只读文件系统|权限|不允许/i;

export interface StructuredDenial {
  kind: SandboxDenialKind;
  /** Path or host the retry would open. */
  target?: string | undefined;
  /** What the retry opens, for the note shown after approval. */
  opened: string;
  /** For network denials: proxy allowlist widening vs host network for one command. */
  networkWidening?: SandboxNetworkWidening | undefined;
}

type NetworkUse = {
  used: boolean;
  raw: boolean;
  dedicated: boolean;
  target?: string | undefined;
};

function firstPositional(argv: readonly string[], valueOpts: ReadonlySet<string>): string | undefined {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") return argv[i + 1];
    if (valueOpts.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    return a.toLowerCase();
  }
  return undefined;
}

const GIT_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);
const PACKAGE_VALUE_OPTS = new Set(["--prefix", "--dir", "-C", "--cwd", "--workspace", "-w", "--filter", "--registry", "--cache", "--userconfig"]);

function needsNetwork(prog: string, argv: readonly string[]): boolean {
  if (DEDICATED_NETWORK_PROGRAMS.has(prog)) return true;
  if (!CONDITIONAL_NETWORK_PROGRAMS.has(prog)) return false;
  if (prog === "npx") return true;
  const allowed = NETWORK_SUBCOMMANDS[prog];
  if (!allowed) return false;
  const sub = firstPositional(argv, prog === "git" ? GIT_VALUE_OPTS : PACKAGE_VALUE_OPTS);
  return sub !== undefined && allowed.has(sub);
}

function hostFromArg(arg: string): string | undefined {
  const trimmed = arg.trim();
  if (!trimmed || trimmed.startsWith("-") || trimmed.startsWith("@")) return undefined;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
      const host = new URL(trimmed).hostname.replace(/^\[|\]$/g, "");
      return host || undefined;
    }
  } catch {
    /* not a URL */
  }
  let host = trimmed.includes("@") ? trimmed.slice(trimmed.lastIndexOf("@") + 1) : trimmed;
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end > 0) host = host.slice(1, end);
  } else {
    const withPort = /^([^:]+):(\d+)$/.exec(host);
    if (withPort) host = withPort[1]!;
  }
  if (isIP(host) !== 0) return host;
  if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host) || host === "localhost") return host;
  return undefined;
}

function targetFromArgs(args: readonly string[]): string | undefined {
  for (const arg of args) {
    const host = hostFromArg(arg);
    if (host) return host;
  }
  return undefined;
}

function networkUse(command: string, cwd: string): NetworkUse {
  const view = bashView(command, cwd);
  if (view.parsed.unresolved) return { used: false, raw: false, dedicated: false };
  let used = false;
  let raw = false;
  let dedicated = false;
  let rawTarget: string | undefined;
  let anyTarget: string | undefined;
  for (const { argv } of view.parsed.invocations) {
    const name = basename(argv[0] ?? "").toLowerCase();
    if (!needsNetwork(name, argv)) continue;
    used = true;
    if (DEDICATED_NETWORK_PROGRAMS.has(name)) dedicated = true;
    const target = targetFromArgs(argv.slice(1));
    if (RAW_NETWORK_PROGRAMS.has(name)) {
      raw = true;
      rawTarget ??= target;
    }
    anyTarget ??= target;
  }
  return {
    used,
    raw,
    dedicated,
    target: raw ? (rawTarget ?? anyTarget) : anyTarget,
  };
}

function deniedWrite(command: string, cwd: string, policy: ResolvedSandbox): string | undefined {
  const view = bashView(command, cwd);
  for (const path of bashWritePaths(view)) {
    if (!assertPathAllowed(path, "write", policy, cwd).ok) return path;
  }
  return undefined;
}

/** A Windows executable invoked under the WSL bwrap backend cannot be confined:
 * WSL interop launches it on the Windows host outside the Linux mount and
 * network namespaces. Treat it as a jail limitation up front so the normal
 * escalation adjudication decides a native host run instead of letting a
 * supposedly sandboxed command escape silently. */
export function wslWindowsExecutableDenial(
  command: string,
  cwd: string,
  backend: SandboxBackend | undefined,
): StructuredDenial | undefined {
  if (backend !== "wsl-bwrap") return undefined;
  const view = bashView(command, cwd);
  for (const { argv } of view.parsed.invocations) {
    const raw = argv[0];
    if (!raw) continue;
    const exe = basename(raw.replace(/\\/g, "/"));
    if (/\.exe$/i.test(exe)) {
      return {
        kind: "other",
        target: exe,
        opened: `native Windows execution of ${exe}`,
      };
    }
  }
  return undefined;
}

/** The narrow denial a failed sandboxed command actually hit, or undefined
 * when the failure is not attributable to the jail. `output` is optional so
 * callers that already know the command was jailed can classify statically;
 * when supplied it suppresses false escalations from ordinary failure exits. */
export function structuredSandboxDenial(
  command: string,
  cwd: string,
  policy: ResolvedSandbox,
  proxyRefusals: readonly string[],
  output?: string,
): StructuredDenial | undefined {
  if (policy.mode === "off") return undefined;
  if (proxyRefusals.length > 0 && policy.networkPolicy.mode === "proxy") {
    return {
      kind: "network",
      target: proxyRefusals[0],
      opened: `hosts ${proxyRefusals.join(", ")}`,
      networkWidening: "proxy-allowlist",
    };
  }
  if (policy.networkPolicy.mode !== "full") {
    const use = networkUse(command, cwd);
    if (use.used) {
      // Conditional clients (git/npm/cargo/...) fail for local reasons all the
      // time (tests, builds, non-repo status). Require actual network failure
      // evidence before turning their exit into an escalation prompt.
      if (!use.dedicated && output !== undefined && !NETWORK_FAILURE_RE.test(output)) return undefined;
      const canUseProxy = policy.networkPolicy.mode === "proxy" && Boolean(policy.proxyUrl);
      if (use.raw || !canUseProxy) {
        return {
          kind: "network",
          ...(use.target ? { target: use.target } : {}),
          opened: use.raw
            ? use.target
              ? `raw network access to ${use.target} for this one command`
              : "raw network access for this one command"
            : use.target
              ? `host ${use.target}`
              : "network for this one command",
          networkWidening: "host-network",
        };
      }
      return {
        kind: "network",
        ...(use.target ? { target: use.target } : {}),
        opened: use.target ? `host ${use.target}` : "network for this one command",
        networkWidening: "proxy-allowlist",
      };
    }
  }
  const write = deniedWrite(command, cwd, policy);
  if (write && (output === undefined || WRITE_FAILURE_RE.test(output))) {
    return { kind: "write", target: write, opened: `write access to ${write}` };
  }
  if (policy.strictReadModel && isReadOnlyCommand(command)) {
    const view = bashView(command, cwd);
    const primaryProg = basename(view.parsed.segments[0]?.trim().split(/\s+/)[0] ?? "").toLowerCase();
    if (!BENIGN_NONZERO_READ_PROGRAMS.has(primaryProg)) {
      return { kind: "read", opened: "host reads for this one command" };
    }
  }
  return undefined;
}

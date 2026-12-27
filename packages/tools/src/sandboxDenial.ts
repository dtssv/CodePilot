// A jail denial is decided from the command and the sandbox policy, not from
// whatever the command printed. Output can repeat a denial string without the
// jail having refused anything.

import { isIP } from "node:net";
import { basename } from "node:path";
import type { ResolvedSandbox, SandboxDenialKind, SandboxNetworkWidening } from "@codepilot/contracts/sandbox.js";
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

const NETWORK_PROGRAMS = new Set([...RAW_NETWORK_PROGRAMS, "curl", "wget", "git", "npm", "pnpm", "yarn", "pip", "pip3", "cargo", "go", "gem", "bundle"]);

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
  target?: string | undefined;
};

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
  if (view.parsed.unresolved) return { used: false, raw: false };
  let used = false;
  let raw = false;
  let rawTarget: string | undefined;
  let anyTarget: string | undefined;
  for (const { argv } of view.parsed.invocations) {
    const name = basename(argv[0] ?? "").toLowerCase();
    if (!NETWORK_PROGRAMS.has(name)) continue;
    used = true;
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

/** The narrow denial a failed sandboxed command actually hit, or undefined
 * when the failure is not attributable to the jail. */
export function structuredSandboxDenial(command: string, cwd: string, policy: ResolvedSandbox, proxyRefusals: readonly string[]): StructuredDenial | undefined {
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
      if (use.raw) {
        return {
          kind: "network",
          ...(use.target ? { target: use.target } : {}),
          opened: use.target ? `raw network access to ${use.target} for this one command` : "raw network access for this one command",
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
  if (write) {
    return { kind: "write", target: write, opened: `write access to ${write}` };
  }
  if (policy.strictReadModel && isReadOnlyCommand(command)) {
    return { kind: "read", opened: "host reads for this one command" };
  }
  return undefined;
}

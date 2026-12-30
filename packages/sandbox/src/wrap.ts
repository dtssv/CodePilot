// OS-level sandboxing for tool execution. Two layers driven by one
// SandboxConfig: process layer (bash via sandbox-exec/bwrap/WSL) and tool
// layer (assertPathAllowed validates paths before I/O). Pure Node;
// dependency-free; never throws from detection.

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildSandboxUnavailable,
  detectSandboxBackend,
  jobObjectLauncherPath,
  landlockLauncherCapabilities,
  landlockLauncherPath,
  slirp4netnsPath,
  winAclNetProvisioned,
} from "./backend.js";
import { filesystemEnforced } from "./capabilityMatrix.js";
import { ensureControlPlaceholders } from "./controlPlaceholders.js";
import { winPathToWsl } from "./pathUtils.js";
import { networkDenied, sensitiveReadPathsForJail } from "./policy.js";
import { linuxSandboxSeccompFilter } from "./seccompFilter.js";
import { ensureWinAclCarve, ensureWinAclGrant } from "./winAcl.js";

export {
  ensureControlPlaceholders,
  releaseControlPlaceholders,
} from "./controlPlaceholders.js";

/** Path containment for grant pairing: case- and separator-insensitive
 * because win32-acl only ever runs against the Windows filesystem, and the
 * comparison must be boundary-aligned so `ws` does not swallow `ws2`. */
function pathContainsRoot(root: string, path: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const r = norm(root);
  const c = norm(path);
  return c === r || c.startsWith(`${r}/`);
}

/** The deepest writable root containing `path` — the one whose inherited
 * grant a write inside the jail would actually ride. */
function deepestContainingRoot(roots: readonly string[], path: string): string | undefined {
  let best: string | undefined;
  for (const root of roots) {
    if (!pathContainsRoot(root, path)) continue;
    if (best === undefined || root.length > best.length) best = root;
  }
  return best;
}

import { buildSeatbeltProfile, runtimeToolchainRoots, sshAgentForwardTarget } from "./seatbeltProfile.js";

export {
  buildSeatbeltProfile,
  sbplString,
  sshAgentForwardTarget,
} from "./seatbeltProfile.js";

import type { ResolvedSandbox, SandboxBackend, ShellEnvOptions, WrappedCommand } from "@codepilot/contracts/sandbox.js";

// ---------------------------------------------------------------------------
// Layer 1: process sandbox for bash
// ---------------------------------------------------------------------------

/** Roots to mount read-write. Only roots that exist are bindable at all —
 * bwrap refuses a missing source, and mounting any ancestor instead would
 * hand writes on that ancestor's whole subtree to the jail. A missing root is
 * simply dropped: it cannot be written while absent, and interactive grants
 * create their directory chain at grant time. */
function bindableRoots(roots: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const root of roots) {
    if (existsSync(root)) out.add(root);
  }
  return [...out];
}

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** Denial stub executed by the host shell (sh on POSIX, cmd.exe on Windows)
 * that refuses a command with exit code 126 and an explanation on stderr. */
function denialStub(message: string): string {
  if (process.platform === "win32") {
    // cmd.exe has no stream `>`; escape only real cmd metacharacters so the
    // echoed text keeps its quotes/parentheses intact.
    const escaped = message.replace(/[&|<>^]/g, (c) => `^${c}`);
    return `echo ${escaped} 1>&2 & exit 126`;
  }
  return `echo ${shellQuote(message)} >&2; exit 126`;
}

/** Write the Linux seccomp filter into the private temp dir and return its
 * host path. `allowUnixSockets` is set only for an explicitly forwarded local
 * socket (ssh-agent under full egress); see seccompFilter.ts for why a BPF
 * filter cannot narrow AF_UNIX to a single path. */
function writeLinuxSeccompFilter(policy: ResolvedSandbox, allowUnixSockets: boolean, tag: string): string {
  const filter = linuxSandboxSeccompFilter(process.arch === "arm64" ? "arm64" : "x64", { allowUnixSockets });
  if (!policy.privateTmpDir) throw new Error("private temp dir unavailable for seccomp filter");
  mkdirSync(policy.privateTmpDir, { recursive: true, mode: 0o700 });
  const hostPath = join(policy.privateTmpDir, `seccomp-${tag}-${process.pid}-${randomBytes(4).toString("hex")}.bpf`);
  writeFileSync(hostPath, filter, { mode: 0o600 });
  return hostPath;
}

/** Return the bwrap `--seccomp` argv plus the shell redirection that feeds it.
 * A jail that cannot install the filter must not run. */
function bwrapSeccomp(policy: ResolvedSandbox, wsl: boolean): { args: string[]; redirect: string } {
  if (process.platform !== "linux" && !wsl) return { args: [], redirect: "" };
  // bwrap also binds the ssh-agent socket when it is forwarded (full-egress
  // sessions only); that explicit local socket needs AF_UNIX creation.
  const agentSock = !wsl ? sshAgentForwardTarget(policy) : null;
  const hostPath = writeLinuxSeccompFilter(policy, agentSock !== null, "bwrap");
  const visible = wsl ? winPathToWsl(hostPath) : hostPath;
  // fd 9: slirp orchestration already owns fd 3 for its ready FIFO, and
  // bwrap's info/block pair uses 10 and 11.
  return { args: ["--seccomp", "9"], redirect: ` 9<${shellQuote(visible)}` };
}

/** Resolve a setpriv binary that can install a raw BPF seccomp filter before
 * exec (util-linux `--seccomp-filter`). Landlock is Linux-only in production;
 * a non-Linux host only reaches this through the forced-backend test seam, so
 * the conventional path keeps structural composition inspectable there. */
function setprivPath(opts?: WrapCommandOptions): string | null {
  if (opts?.setprivPath !== undefined) return opts.setprivPath;
  for (const p of ["/usr/bin/setpriv", "/bin/setpriv", "/usr/local/bin/setpriv"]) {
    if (existsSync(p)) return p;
  }
  return process.platform === "linux" ? null : "/usr/bin/setpriv";
}

/** Prefix `export`s routing a sandboxed command's HTTP(S) traffic through the
 * loopback allowlist proxy when a "proxy" policy is active and
 * policy.proxyUrl is set; no-op otherwise. `hostOverride` rewrites the proxy
 * host in the exported URLs (enforced bwrap path reaches the host proxy via
 * the slirp gateway address). */
function withProxyEnv(command: string, policy: ResolvedSandbox, hostOverride?: string): string {
  if (policy.networkPolicy.mode !== "proxy" || !policy.proxyUrl) return command;
  let url = policy.proxyUrl;
  if (hostOverride) {
    try {
      const u = new URL(policy.proxyUrl);
      u.hostname = hostOverride;
      url = u.toString().replace(/\/$/, "");
    } catch {
      /* keep the original url if it does not parse */
    }
  }
  const q = shellQuote(url);
  // Set both upper/lowercase forms (tools vary) and clear NO_PROXY so nothing
  // is exempted from the allowlist.
  const exports = [
    `HTTP_PROXY=${q}`,
    `HTTPS_PROXY=${q}`,
    `ALL_PROXY=${q}`,
    `http_proxy=${q}`,
    `https_proxy=${q}`,
    `all_proxy=${q}`,
    `NO_PROXY=''`,
    `no_proxy=''`,
  ];
  // Brokered hosts are TLS-terminated by the proxy, so sandboxed TLS clients
  // must trust the local CA. NODE_EXTRA_CA_CERTS is additive to node's own
  // store and gets the bare CA; the replacing channels (openssl/curl/python/
  // git) get the combined system+local bundle written at session start, or
  // real certificates of non-brokered hosts would no longer verify.
  if (policy.networkPolicy.inject && policy.networkPolicy.inject.length > 0) {
    const certPath = shellQuote(`${policy.privateTmpDir}/proxy-ca-cert.pem`);
    const bundlePath = shellQuote(`${policy.privateTmpDir}/proxy-ca-bundle.pem`);
    exports.push(
      `NODE_EXTRA_CA_CERTS=${certPath}`,
      `SSL_CERT_FILE=${bundlePath}`,
      `REQUESTS_CA_BUNDLE=${bundlePath}`,
      `CURL_CA_BUNDLE=${bundlePath}`,
      `GIT_SSL_CAINFO=${bundlePath}`,
    );
  }
  return `export ${exports.join(" ")}; ${command}`;
}

/** The slirp gateway address: from inside the network namespace this host
 * address NATs to the host's loopback, so the loopback allowlist proxy is
 * reachable here. slirp binds its real-world outbound sockets to host loopback
 * (--outbound-addr=127.0.0.1), so a public IP is unroutable from the namespace
 * — the proxy at this gateway is the only egress that works. */
const SLIRP_GATEWAY = "10.0.2.2";

/** Export prefix that points conventional temp variables at the project-private
 * temp directory. Applied inside the sandboxed POSIX shell; a user command can
 * still deliberately override the variables afterwards. */
function privateTmpExports(policy: ResolvedSandbox, tmpDir: string = policy.privateTmpDir): string | null {
  if (policy.tmpWrite !== "private") return null;
  const q = shellQuote(tmpDir);
  return `export TMPDIR=${q} TMP=${q} TEMP=${q}`;
}

// Resource blast-radius caps for sandboxed commands. The filesystem and
// network dimensions are jailed by the backend; without these a fork bomb or
// fd flood inside the sandbox consumes the host directly. RLIMIT_NPROC counts
// user-wide (not per-tree), so the cap cannot be tight without breaking
// legitimate builds next to a busy desktop — 2048 is generous headroom for
// real work yet still cuts an exponential fork cascade to a fraction of the
// system limit, keeping the host recoverable; the kill ladder then reaps the
// process group. Failures to apply a limit are ignored so a restricted host
// hard limit never blocks the command itself.
const RESOURCE_LIMIT_PREAMBLE = "ulimit -c 0 2>/dev/null; ulimit -u 2048 2>/dev/null; ulimit -n 4096 2>/dev/null; ";

function withPrivateTmpEnv(command: string, policy: ResolvedSandbox, tmpDir: string = policy.privateTmpDir): string {
  const exports = privateTmpExports(policy, tmpDir);
  const denied = networkDenied(policy) ? "unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy NO_PROXY no_proxy" : "";
  const prefixed = `${RESOURCE_LIMIT_PREAMBLE}${command}`;
  const body = denied ? `${denied}; ${prefixed}` : prefixed;
  return exports ? `${exports}; ${body}` : body;
}

/** Create the private temp root needed by bind-based backends. wrapCommand is
 * synchronous, so this small mkdir happens here rather than in session startup. */
function ensurePrivateTmpDir(policy: ResolvedSandbox): boolean {
  if (policy.tmpWrite !== "private") return true;
  try {
    mkdirSync(policy.privateTmpDir, { recursive: true, mode: 0o700 });
    if (!lstatSync(policy.privateTmpDir).isDirectory()) return false;
    if (process.platform !== "win32") chmodSync(policy.privateTmpDir, 0o700);
    return true;
  } catch {
    return false;
  }
}

/**
 * POSIX-shell orchestration: run bwrap --unshare-net under a slirp4netns
 * userspace net stack confined to the loopback proxy. Uses FIFOs to coordinate
 * bwrap's child-pid + block; any setup failure exits non-zero (fail-closed).
 */
function buildSlirpOrchestration(bwrapInnerCmd: string, slirp: string): string {
  const sq = shellQuote;
  // The inner command, wrapped so bwrap blocks it on fd 3 (fed by the block
  // FIFO) until slirp is ready. `read` on fd 3 returns once we write the FIFO.
  const script = [
    `__sb_dir=$(mktemp -d)`,
    `__sb_info="$__sb_dir/info"; __sb_block="$__sb_dir/block"; __sb_ready="$__sb_dir/ready"`,
    `mkfifo "$__sb_block"`,
    `: > "$__sb_info"; : > "$__sb_ready"`,
    `__sb_bwrap=""; __sb_slirp=""`,
    `__sb_cleanup() { [ -n "$__sb_slirp" ] && kill "$__sb_slirp" 2>/dev/null; [ -n "$__sb_bwrap" ] && kill "$__sb_bwrap" 2>/dev/null; rm -rf "$__sb_dir"; }`,
    `trap __sb_cleanup EXIT INT TERM`,
    // Single-digit fds only: /bin/sh (dash) cannot redirect fds >= 10.
    `exec 4<>"$__sb_block"`,
    // bwrap: report child-pid on fd 10 (→info FIFO), block inner cmd on fd 11
    // (←block FIFO). Backgrounded so we can wire slirp to its namespace.
    `${bwrapInnerCmd} 5>"$__sb_info" 3<>"$__sb_block" & __sb_bwrap=$!`,
    // Read the namespace child-pid bwrap wrote as JSON {"child-pid":N,...}.
    `__sb_json=""; __sb_n=0`,
    `while [ "$__sb_n" -lt 300 ]; do`,
    `  if [ -s "$__sb_info" ]; then __sb_json=$(cat "$__sb_info"); break; fi`,
    `  kill -0 "$__sb_bwrap" 2>/dev/null || break`,
    `  __sb_n=$((__sb_n + 1)); sleep 0.01`,
    `done`,
    `__sb_pid=$(printf '%s' "$__sb_json" | sed -n 's/.*"child-pid":[ ]*\\([0-9][0-9]*\\).*/\\1/p')`,
    `if [ -z "$__sb_pid" ]; then echo ${sq("[sandbox] enforced-proxy: could not read sandbox pid")} >&2; exit 126; fi`,
    // Start slirp4netns on that pid; --outbound-addr pins egress to host
    // loopback so nothing but the gateway→proxy path is routable. --ready-fd
    // 3 → ready FIFO signals when tap0 is configured.
    `${sq(slirp)} --configure --mtu=65520 --disable-dns --outbound-addr=127.0.0.1 --ready-fd=6 "$__sb_pid" tap0 6>"$__sb_ready" >/dev/null 2>&1 & __sb_slirp=$!`,
    `__sb_ready_ok=0; __sb_n=0`,
    `while [ "$__sb_n" -lt 300 ]; do`,
    `  if [ -s "$__sb_ready" ]; then __sb_ready_ok=1; break; fi`,
    `  kill -0 "$__sb_slirp" 2>/dev/null || break`,
    `  __sb_n=$((__sb_n + 1)); sleep 0.01`,
    `done`,
    `if [ "$__sb_ready_ok" != 1 ]; then echo ${sq("[sandbox] enforced-proxy: slirp4netns failed to start")} >&2; exit 126; fi`,
    // Release the inner command now that the network stack is up.
    `printf '\\n' >&4`,
    // Wait for the sandboxed command; propagate its exit status.
    `__sb_status=0`,
    `wait "$__sb_bwrap" || __sb_status=$?`,
    `exec 4>&-`,
    `exit "$__sb_status"`,
  ].join("\n");
  // Run the orchestration in its own sh so the traps/FIFOs stay self-contained.
  return `/bin/sh -c ${sq(script)}`;
}

/** Env var names that look like credentials (case-insensitive substring). */
const SECRET_ENV_NAME = /KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL/i;

function envGlob(pattern: string): RegExp {
  const body = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${body}$`);
}

/**
 * AI-provider credential variables the agent itself brokers: model access goes
 * through the host process, so a shell command never has a legitimate need for
 * these — while `env`, a rogue build script, or a prompt-injected command can
 * lift all of them in one shot. Scrubbed unconditionally rather than behind an
 * opt-in flag; an explicit `passthrough` entry can still override for the rare
 * proxying setup that genuinely needs one.
 */
const PROVIDER_ENV_NAME =
  /^(?:ANTHROPIC|OPENAI|OPENROUTER|GEMINI|GOOGLE|MISTRAL|DEEPSEEK|MOONSHOT|KIMI|ZHIPU|DASHSCOPE|DOUBAO|XAI|GROQ|TOGETHER|FIREWORKS|COHERE|PERPLEXITY|AZURE_OPENAI|VOLCENGINE|HUNYUAN|SILICONFLOW|BAILIAN|MINIMAX|STEPFUN|NOVITA|LMSTUDIO|OLLAMA|AWS_BEDROCK|VERTEX)_[A-Z0-9_]*(?:KEY|TOKEN|SECRET)$/i;

/** Whether a model-run shell may see `name` under `opts`. */
export function shellEnvAllowed(name: string, opts?: ShellEnvOptions): boolean {
  const passthroughHit = (opts?.passthrough ?? []).some((p) => envGlob(p).test(name));
  if (passthroughHit) return true;
  if (PROVIDER_ENV_NAME.test(name)) return false;
  if (opts?.excludeSecrets === false || !SECRET_ENV_NAME.test(name)) return true;
  return false;
}

export function modelShellEnv(base: NodeJS.ProcessEnv = process.env, opts?: ShellEnvOptions): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined && shellEnvAllowed(k, opts)) out[k] = v;
  }
  out.PAGER = "cat";
  out.GIT_PAGER = "cat";
  out.NO_COLOR = "1";
  out.TERM = "dumb";
  // Never let git drop into an interactive credential/editor prompt that would
  // hang the non-interactive shell.
  out.GIT_TERMINAL_PROMPT = "0";
  // wsl.exe otherwise emits UTF-16LE diagnostics (locale warnings, boot
  // notices) that decode as binary garbage in a UTF-8 pipe.
  if (process.platform === "win32") out.WSL_UTF8 = "1";
  return out;
}

interface WrapCommandOptions {
  /** Test seam: force the backend instead of probing the host. */
  backend?: SandboxBackend | undefined;
  /** Test seam: force the slirp4netns path (or null for "absent"). */
  slirpPath?: string | null | undefined;
  /** Test seam: force the Landlock launcher path (or null for "absent"). */
  landlockPath?: string | null | undefined;
  /** Test seam: force the setpriv launcher path used to arm seccomp before
   * Landlock exec (or null for "absent"). */
  setprivPath?: string | null | undefined;
  /** Test seam: force the jobobject helper path (or null for "absent"). */
  jobobjectPath?: string | null | undefined;
}

export function wrapCommand(command: string, policy: ResolvedSandbox, opts?: WrapCommandOptions): WrappedCommand {
  if (policy.mode === "off") {
    return { command, sandboxed: false, backend: "none" };
  }
  const backend = opts?.backend ?? detectSandboxBackend();
  // Enforced-proxy bwrap run: give the namespace a userspace network stack
  // (slirp4netns) confined to the loopback proxy. Fail closed if slirp4netns
  // is unavailable.
  const proxyMode = policy.networkPolicy.mode === "proxy" && !!policy.proxyUrl;
  const slirp = proxyMode && backend === "bwrap" ? (opts?.slirpPath !== undefined ? opts.slirpPath : slirp4netnsPath()) : null;
  const enforcedBwrapProxy = proxyMode && backend === "bwrap" && !!slirp;

  // Force child tools through the loopback proxy via env vars (cooperative).
  // The enforced bwrap path injects env inside the namespace instead, so skip
  // the host-loopback export here.
  if (!enforcedBwrapProxy) {
    command = withProxyEnv(command, policy);
  }
  if (backend === "none") {
    const unavailable = buildSandboxUnavailable();
    if (policy.fallback === "allow-unsandboxed") {
      return {
        command,
        sandboxed: false,
        backend: "none",
        warning: `[sandbox] WARNING: no OS sandbox available on this host (${process.platform}); command is running UNSANDBOXED. ${unavailable.hint}`,
        unavailable,
      };
    }
    return {
      command: denialStub(
        `[sandbox] denied: sandbox mode "${policy.mode}" is configured but no ` + `OS sandbox backend is available on this host. ${unavailable.hint}`,
      ),
      sandboxed: false,
      backend: "none",
      unavailable,
    };
  }
  // Unconditional: scratch must exist under every tmp posture or bind backends
  // silently drop the only writable slice of ~/.codepilot.
  if (!ensurePrivateTmpDir(policy)) {
    return {
      command: denialStub(
        `[sandbox] denied: could not create or verify the project-private temp/scratch directory ` +
          `${policy.privateTmpDir}. Set sandbox.tmpWrite="host" to use the host OS temp, ` +
          `or fix the project-state directory permissions.`,
      ),
      sandboxed: false,
      backend,
    };
  }
  if (backend === "seatbelt") {
    const profile = buildSeatbeltProfile(policy);
    const inner = withPrivateTmpEnv(command, policy);
    return {
      command: `/usr/bin/sandbox-exec -p ${shellQuote(profile)} /bin/sh -c ${shellQuote(inner)}`,
      sandboxed: true,
      backend,
    };
  }
  // Bind mounts and ACL carves name filesystem objects. A control path that
  // does not exist yet cannot be named, so the jail would let the command
  // create it. Seatbelt matches path patterns and does not need this.
  if (backend === "bwrap" || backend === "wsl-bwrap" || backend === "landlock" || backend === "win32-acl") {
    try {
      ensureControlPlaceholders(policy.controlPaths ?? []);
    } catch (err) {
      return {
        command: denialStub(`[sandbox] denied: could not prepare control-path placeholders (${(err as Error).message}).`),
        sandboxed: false,
        backend,
      };
    }
  }
  if (backend === "landlock") {
    return wrapLandlockCommand(command, policy, backend, proxyMode, opts);
  }
  if (!filesystemEnforced(backend)) {
    return wrapUnenforcedBackendCommand(command, policy, backend);
  }
  if (backend === "win32-acl") {
    return wrapWin32AclCommand(command, policy, backend, proxyMode, opts);
  }
  if (backend === "wsl-bwrap") {
    return wrapWslBwrapCommand(command, policy, backend);
  }
  return wrapBwrapCommand(command, policy, backend, proxyMode, slirp, enforcedBwrapProxy);
}

function wrapLandlockCommand(command: string, policy: ResolvedSandbox, backend: SandboxBackend, proxyMode: boolean, opts?: WrapCommandOptions): WrappedCommand {
  // Landlock is a filesystem jail only — it cannot create a network
  // namespace. A restricted network policy (proxy/off) fails closed rather
  // than silently running with full egress. Only "full" is served.
  if (proxyMode || networkDenied(policy)) {
    const want = `"${policy.networkPolicy.mode}"`;
    return {
      command: denialStub(
        `[sandbox] denied: network mode ${want} cannot be enforced under the ` +
          `Landlock backend (a filesystem jail with no network namespace). ` +
          `Install bubblewrap (+ slirp4netns for proxy egress) to restrict the ` +
          `network, or set the network mode to "full".`,
      ),
      sandboxed: false,
      backend,
    };
  }
  // The launcher grants write access to writable roots; protected metadata
  // (`.git`) inside a root is re-scoped read-only (same carve as bwrap's
  // --ro-bind over the rw bind).
  const launcher = opts?.landlockPath !== undefined ? opts.landlockPath : landlockLauncherPath();
  if (!launcher) {
    const unavailable = buildSandboxUnavailable();
    return {
      command: denialStub(`[sandbox] denied: the Landlock backend was selected but no launcher is installed. ${unavailable.hint}`),
      sandboxed: false,
      backend: "none",
      unavailable,
    };
  }
  // Landlock has no network namespace and cannot install a seccomp filter
  // itself, so arm the same process-layer seccomp deny list via setpriv before
  // exec'ing the launcher. The filter survives execve; the launcher's Landlock
  // setup does not need any denied syscall. Fail closed when the filter cannot
  // be installed rather than running a Landlock jail without process hardening.
  const seccompPath = setprivPath(opts);
  if (!seccompPath) {
    return {
      command: denialStub(
        `[sandbox] denied: the Landlock backend requires setpriv (util-linux with ` +
          `--seccomp-filter support) to install the seccomp process filter; install util-linux or ` +
          `use the bwrap backend.`,
      ),
      sandboxed: false,
      backend,
    };
  }
  let filterPath: string;
  try {
    filterPath = writeLinuxSeccompFilter(policy, false, "landlock");
  } catch (err) {
    return {
      command: denialStub(`[sandbox] denied: could not write the seccomp filter (${(err as Error).message}).`),
      sandboxed: false,
      backend,
    };
  }
  const args: string[] = [seccompPath, "--no-new-privs", "--seccomp-filter", filterPath, "--", launcher];
  for (const root of bindableRoots(policy.writableRoots)) {
    args.push("--rw", root);
  }
  // Carve protected metadata back out as read-only, AFTER the rw grants so
  // the read-only scope wins for those subpaths.
  for (const p of [...policy.protectedSubpaths, ...(policy.controlPaths ?? [])]) {
    if (existsSync(p)) args.push("--ro", p);
  }
  for (const slice of [policy.scratchDir, policy.privateTmpDir]) {
    if (slice && existsSync(slice)) args.push("--rw", slice);
  }
  const launcherReport = landlockLauncherCapabilities(launcher);
  if (launcherReport?.capabilities.includes("sensitive-read-deny")) {
    for (const p of sensitiveReadPathsForJail()) args.push("--deny-read", p);
  }
  args.push("--", "/bin/sh", "-c", withPrivateTmpEnv(command, policy));
  return { command: args.map(shellQuote).join(" "), sandboxed: true, backend };
}

function wrapUnenforcedBackendCommand(command: string, policy: ResolvedSandbox, backend: SandboxBackend): WrappedCommand {
  // Matrix-driven fail-closed: this backend exists but cannot confine writes
  // (win32-jobobject today — process-tree lifecycle only). It must NEVER claim
  // sandboxed: the fallback decision applies exactly as if no backend existed,
  // because for filesystem purposes none does.
  const unavailable = buildSandboxUnavailable();
  if (policy.fallback === "allow-unsandboxed") {
    // The operator accepted bare execution — but where the backend still adds
    // real value, use it without claiming confinement. On win32 the jobobject
    // helper binds the process tree's lifetime: worth riding, never worth
    // lying about.
    if (backend === "win32-jobobject") {
      const helper = jobObjectLauncherPath();
      if (helper) {
        return {
          command,
          shell: helper,
          shellArgs: ["--"],
          sandboxed: false,
          backend,
          warning:
            `[sandbox] WARNING: backend "${backend}" cannot confine filesystem writes ` +
            `(process-tree lifecycle only); command is running WITHOUT write isolation. ` +
            `Treat this host as unsandboxed for write purposes. ${unavailable.hint}`,
          unavailable,
        };
      }
    }
    return {
      command,
      sandboxed: false,
      backend,
      warning:
        `[sandbox] WARNING: backend "${backend}" cannot enforce filesystem confinement; ` +
        `command is running UNSANDBOXED for write purposes. ${unavailable.hint}`,
      unavailable,
    };
  }
  return {
    command: denialStub(
      `[sandbox] denied: sandbox mode "${policy.mode}" requires filesystem confinement the ` +
        `backend "${backend}" cannot enforce (see capability matrix). Refusing to run ` +
        `write-capable commands bare. ${unavailable.hint}`,
    ),
    sandboxed: false,
    backend,
    unavailable,
  };
}

function wrapWin32AclCommand(command: string, policy: ResolvedSandbox, backend: SandboxBackend, proxyMode: boolean, opts?: WrapCommandOptions): WrappedCommand {
  // Native Windows path: restricted-token confinement through the jobobject
  // helper. Write capability is carved per target with hash-derived
  // capability SIDs; the confined token carries only those SIDs, so every
  // other object on the host denies writes by DACL. Grants are standing and
  // idempotent — the first wrap per process performs the helper round-trip,
  // later wraps reuse the in-process cache entry.
  const helper = opts?.jobobjectPath !== undefined ? opts.jobobjectPath : jobObjectLauncherPath();
  if (helper && ensurePrivateTmpDir(policy)) {
    const grantTargets = [policy.privateTmpDir, ...policy.writableRoots.filter((r) => existsSync(r))];
    const sids: string[] = [];
    const failures: string[] = [];
    const rootSids = new Map<string, string>();
    for (const target of grantTargets) {
      const grant = ensureWinAclGrant(helper, target);
      if (grant.ok) {
        if (!sids.includes(grant.sid)) sids.push(grant.sid);
        rootSids.set(target, grant.sid);
      } else {
        failures.push(`${target}: ${grant.error ?? "grant failed"}`);
      }
    }
    // Carve protected metadata back out of the inherited grants — the POSIX
    // deny/ro-bind parity step. Inside a root every object inherits its
    // write capability, so without the deny ACE a jail writes `.git/hooks`
    // as readily as source files. The deny must name the containing root's
    // capability SID: that is the identity the inherited grant rides. A
    // carve failure is fail-closed exactly like a grant failure — a granted
    // root with plantable hooks is a supply-chain execution door, not a
    // degraded sandbox.
    for (const protectedPath of [...policy.protectedSubpaths, ...(policy.controlPaths ?? [])]) {
      if (!existsSync(protectedPath)) continue;
      const root = deepestContainingRoot(policy.writableRoots, protectedPath);
      if (!root) continue;
      const sid = rootSids.get(root);
      if (!sid) continue;
      const carve = ensureWinAclCarve(helper, protectedPath, sid);
      if (!carve.ok) {
        failures.push(`${protectedPath}: ${carve.error ?? "carve failed"}`);
      }
    }
    for (const slice of [policy.scratchDir, policy.privateTmpDir]) {
      if (!slice || !existsSync(slice)) continue;
      const grant = ensureWinAclGrant(helper, slice);
      if (grant.ok) {
        if (!sids.includes(grant.sid)) sids.push(grant.sid);
      } else {
        failures.push(`${slice}: ${grant.error ?? "grant failed"}`);
      }
    }
    if (failures.length === 0 && sids.length > 0) {
      // Network confinement rides a different anchor than the filesystem:
      // WFP filters bind the dedicated sandbox account's SID, so a confined
      // network posture relaunches the command AS that account (run-net)
      // instead of as the restricted same-user token (run). Provisioning is
      // the one-time elevated install of that identity — absent it, the
      // network policy is unenforceable natively and the command must
      // fail-closed rather than run with advisory-only egress.
      const wantsNetConfinement = networkDenied(policy) || proxyMode;
      if (wantsNetConfinement && !winAclNetProvisioned(helper)) {
        const unavailable = buildSandboxUnavailable();
        return {
          command: denialStub(
            `[sandbox] denied: network mode "${policy.networkPolicy.mode}" cannot be enforced on native ` +
              `Windows until the sandbox network identity is provisioned. Run once elevated: ` +
              `codepilot-jobobject.exe setup-elevated (one UAC consent), or set sandbox network mode to "full". ` +
              `Refusing to run the command with advisory-only network. ${unavailable.hint}`,
          ),
          sandboxed: false,
          backend,
          unavailable,
        };
      }
      const shellArgs = [wantsNetConfinement ? "run-net" : "run"];
      for (const sid of sids) shellArgs.push("--sid", sid);
      // The confined token cannot write the user's normal TEMP (DACL'd to
      // the full user), so TEMP/TMP always redirect into the granted
      // private scratch dir regardless of the tmpWrite policy — the
      // alternative is every temp-writing tool breaking inside the jail.
      shellArgs.push("--tempdir", policy.privateTmpDir);
      // Proxy allowlist posture: route egress at the loopback proxy. The
      // environment rides the logon-spawn chain into the confined command,
      // so the injection is enforced-adjacent rather than dialect-dependent
      // — and the WFP loopback complement is what makes raw-socket bypass
      // impossible, not the variables themselves.
      if (wantsNetConfinement && proxyMode && policy.proxyUrl) {
        const q = policy.proxyUrl.replace(/\/$/, "");
        for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
          shellArgs.push("--setenv", `${name}=${q}`);
        }
        shellArgs.push("--setenv", "NO_PROXY=", "--setenv", "no_proxy=");
      }
      shellArgs.push("--");
      return {
        command,
        shell: helper,
        shellArgs,
        sandboxed: true,
        backend,
      };
    }
    // Fail-closed: a confined process without its workspace grants is
    // useless (even legitimate writes deny), and running bare would be
    // the lie the matrix exists to prevent.
    const unavailable = buildSandboxUnavailable();
    return {
      command: denialStub(
        `[sandbox] denied: win32-acl backend could not establish write grants ` +
          `(${failures.join("; ") || "no writable targets"}). Refusing to run the command ` +
          `bare. ${unavailable.hint}`,
      ),
      sandboxed: false,
      backend,
      unavailable,
    };
  }
  // Helper absent or private temp unavailable: never fall through into the
  // POSIX backend construction below — a cmd-dialect command wrapped in
  // bwrap/seatbelt shape would run nowhere while claiming confinement.
  const unavailable = buildSandboxUnavailable();
  return {
    command: denialStub(
      `[sandbox] denied: win32-acl backend selected but the jobobject helper or the ` +
        `private temp root is unavailable. Refusing to run the command bare. ${unavailable.hint}`,
    ),
    sandboxed: false,
    backend,
    unavailable,
  };
}

function wrapWslBwrapCommand(command: string, policy: ResolvedSandbox, backend: SandboxBackend): WrappedCommand {
  // Windows path: re-exec the command inside the default WSL distro under
  // bwrap. The Windows cwd is mapped via /mnt/<drive>/...; writable roots
  // are translated the same way. Network restriction uses --unshare-net.
  const wslRoots = policy.writableRoots.map(winPathToWsl);
  const wslCwd = winPathToWsl(policy.writableRoots[0] ?? resolve("/"));
  const args: string[] = [
    "bwrap",
    // Namespace isolation: user+pid+ipc, no capabilities, new session.
    // `--unshare-user-try` would silently degrade to no userns on restricted
    // kernels while still reporting sandboxed:true — fail the command instead
    // so the degradation is visible.
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--cap-drop",
    "ALL",
    "--new-session",
    // The inner pid namespace does not die with a host-side SIGKILL of the
    // bwrap supervisor unless this is set. Timeouts kill that supervisor.
    "--die-with-parent",
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
  ];
  if (policy.tmpWrite === "private") {
    args.push("--bind", winPathToWsl(policy.privateTmpDir), "/tmp");
  }
  for (const root of wslRoots) {
    args.push("--bind", root, root);
  }
  // Re-bind protected metadata read-only so hooks/config/objects can't be
  // rewritten through an approved shell command. The list is a speculative
  // superset (config.worktree/commondir/gitdir exist only in linked
  // worktrees); bwrap aborts the whole launch when a bind source is absent.
  for (const p of policy.protectedSubpaths) {
    if (existsSync(p)) {
      const wp = winPathToWsl(p);
      args.push("--ro-bind", wp, wp);
    }
  }
  for (const p of policy.controlPaths ?? []) {
    if (existsSync(p)) {
      const wp = winPathToWsl(p);
      args.push("--ro-bind", wp, wp);
    }
  }
  for (const slice of [policy.scratchDir, policy.privateTmpDir]) {
    if (slice && existsSync(slice)) {
      const wp = winPathToWsl(slice);
      args.push("--bind", wp, wp);
    }
  }
  args.push(...bwrapSensitiveMasks(sensitiveReadPathsForJail(), winPathToWsl));
  if (networkDenied(policy)) args.push("--unshare-net");
  const wslSeccomp = bwrapSeccomp(policy, true);
  args.push(...wslSeccomp.args);
  const inner = `cd ${shellQuote(wslCwd)} || exit 127; ${withPrivateTmpEnv(command, policy, winPathToWsl(policy.privateTmpDir))}`;
  args.push("--", "/bin/sh", "-c", inner);
  // `wsl.exe -e` executes a program; it does not parse a shell string. One
  // argv of the quoted bwrap line makes WSL look up an executable by that
  // whole name (`execvpe(...) failed`) and the command never starts.
  return {
    command: args.map(shellQuote).join(" ") + wslSeccomp.redirect,
    shell: "wsl.exe",
    shellArgs: ["-e", "/bin/sh", "-c"],
    sandboxed: true,
    backend,
  };
}

function wrapBwrapCommand(
  command: string,
  policy: ResolvedSandbox,
  backend: SandboxBackend,
  proxyMode: boolean,
  slirp: string | null,
  enforcedBwrapProxy: boolean,
): WrappedCommand {
  // bwrap: mount / read-only, re-bind writable roots rw, fresh /dev+/proc.
  // Proxy mode without slirp4netns cannot enforce the allowlist — degrade to
  // deny-all egress (--unshare-net) instead of either refusing every command
  // or silently falling back to cooperative env vars. The allowlist is honestly
  // unreachable in this state, so the wrapped command announces the degraded
  // egress on stderr before running.
  const degradedProxyDenyAll = proxyMode && !slirp;
  const proxyDegradeNotice = degradedProxyDenyAll
    ? `echo ${shellQuote(
        `[sandbox] warning: slirp4netns is not installed, so the proxy allowlist cannot be ` +
          `enforced on Linux; ALL network egress is denied for this command instead. Install ` +
          `slirp4netns for allowlisted egress, or set the network mode to "full".`,
      )} >&2; `
    : "";
  const args: string[] = [
    "bwrap",
    // Namespace isolation: user+pid+ipc, no capabilities, new session.
    // `--unshare-user-try` would silently degrade to no userns on restricted
    // kernels while still reporting sandboxed:true — fail the command instead
    // so the degradation is visible.
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--cap-drop",
    "ALL",
    "--new-session",
    // The inner pid namespace does not die with a host-side SIGKILL of the
    // bwrap supervisor unless this is set. Timeouts kill that supervisor.
    "--die-with-parent",
  ];
  if (policy.strictReadModel) {
    // Strict reads: empty tmpfs root, then only the allowlisted system and
    // toolchain roots. Writes into the tmpfs layer itself are ephemeral —
    // they die with the namespace and never reach the host. Mount order
    // matters exactly as in the legacy path: writable binds later re-open
    // their subtree rw, ro-carves and sensitive masks come last and win.
    args.push("--tmpfs", "/", "--dev", "/dev", "--proc", "/proc");
    for (const root of linuxStrictReadRoots(policy)) {
      args.push("--ro-bind", root, root);
    }
  } else {
    args.push("--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc");
  }
  if (policy.tmpWrite === "private") {
    args.push("--bind", policy.privateTmpDir, "/tmp");
  }
  for (const root of bindableRoots(policy.writableRoots)) {
    args.push("--bind", root, root);
  }
  // Readable escape hatches must be mounted after the private /tmp overlay.
  // A path under the host temp dir is hidden by that bind otherwise, so
  // readablePaths would not actually open it.
  for (const root of bindableRoots(policy.readableRoots ?? [])) {
    args.push("--ro-bind", root, root);
  }
  // Re-bind protected metadata read-only (after the rw binds, so this wins).
  for (const p of [...policy.protectedSubpaths, ...(policy.controlPaths ?? [])]) {
    if (existsSync(p)) args.push("--ro-bind", p, p);
  }
  for (const slice of [policy.scratchDir, policy.privateTmpDir]) {
    if (slice && existsSync(slice)) args.push("--bind", slice, slice);
  }
  args.push(...bwrapSensitiveMasks());
  const linuxSeccomp = bwrapSeccomp(policy, false);
  if (enforcedBwrapProxy && slirp) {
    // Enforced proxy: isolate the network namespace, attach slirp4netns whose
    // only egress is the loopback proxy. bwrap reports its namespace pid on
    // --info-fd (fd 10) and blocks on --block-fd (fd 11) until tap0 is up.
    const innerCmd = withProxyEnv(withPrivateTmpEnv(command, policy), policy, SLIRP_GATEWAY);
    args.push("--unshare-net", "--info-fd", "5", "--block-fd", "3", ...linuxSeccomp.args, "--", "/bin/sh", "-c", innerCmd);
    const bwrapInner = args.map(shellQuote).join(" ") + linuxSeccomp.redirect;
    return {
      command: buildSlirpOrchestration(bwrapInner, slirp),
      sandboxed: true,
      backend,
    };
  }
  const agentSock = sshAgentForwardTarget(policy);
  if (agentSock) args.push("--bind", agentSock, agentSock);
  if (networkDenied(policy) || degradedProxyDenyAll) args.push("--unshare-net");
  args.push(...linuxSeccomp.args, "--", "/bin/sh", "-c", proxyDegradeNotice + withPrivateTmpEnv(command, policy));
  const bwrapCmd = args.map(shellQuote).join(" ") + linuxSeccomp.redirect;
  return { command: bwrapCmd, sandboxed: true, backend };
}

/**
 * The strict-read mount set for bwrap: system roots the userland cannot run
 * without, toolchain stores that carry code rather than credentials, plus the
 * configured escape hatch. Each root is existence-filtered — bwrap refuses a
 * missing source, and an absent store needs no mount. Credential paths inside
 * allowed roots (`~/.config/gh`, `/etc/shadow`, …) stay masked by
 * bwrapSensitiveMasks regardless of what is mounted here.
 */
export function linuxStrictReadRoots(policy: ResolvedSandbox, home: string = homedir()): string[] {
  const roots = new Set<string>();
  const add = (p: string): void => {
    if (existsSync(p)) roots.add(p);
  };
  // The userland: binaries, shared libraries, the dynamic loader, locale and
  // timezone data. /bin and /sbin are symlinks into /usr on merged-usr
  // distros — binding them by name keeps `/bin/sh` resolution working either
  // way, and duplication is harmless.
  for (const p of ["/usr", "/bin", "/sbin", "/lib", "/lib64"]) add(p);
  // resolv.conf/hosts/nsswitch/passwd/group, TLS certificate bundles, locale,
  // zoneinfo: the network-enabled toolchain cannot start without them, and
  // the per-file layout varies by distro — wholesale is the convergent choice;
  // the genuinely sensitive entries are root-only on a correctly configured
  // host, and /etc/shadow + /etc/sudoers stay masked.
  add("/etc");
  // Third-party toolchain installs are system-level code, not user data.
  add("/opt");
  // Nix / NixOS toolchains.
  add("/nix/store");
  add("/run/current-system/sw");
  // Linuxbrew lives under its own service user, outside $HOME.
  add("/home/linuxbrew/.linuxbrew");
  // Toolchain stores under $HOME: package/registrar caches, version managers,
  // language toolchains. They carry code and metadata, not credentials — the
  // credential-bearing subpaths (`.config/gh`, `.config/gcloud`, …) are masked
  // even while their parent is visible.
  for (const rel of [
    ".npm",
    ".cache",
    ".local/share",
    ".config",
    ".nvm",
    ".pyenv",
    ".rbenv",
    ".sdkman",
    ".gradle",
    ".m2",
    ".ivy2",
    ".go",
    "go",
    ".bun",
    ".cargo",
    ".rustup",
    ".deno",
  ]) {
    add(resolve(home, rel));
  }
  for (const p of policy.readableRoots ?? []) add(p);
  for (const p of runtimeToolchainRoots(home)) add(p);
  return [...roots];
}

/**
 * bwrap args that hide `SENSITIVE_READ_PATHS` inside the jail: a directory is
 * covered by an empty tmpfs, a file by /dev/null. Must follow the rw binds so
 * the mask wins over a writable root that contains it. `toJail` maps a host
 * path to its in-jail path (WSL).
 */
export function bwrapSensitiveMasks(paths: string[] = sensitiveReadPathsForJail(), toJail: (p: string) => string = (p) => p): string[] {
  const args: string[] = [];
  for (const p of paths) {
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    const jp = toJail(p);
    if (st.isDirectory()) args.push("--tmpfs", jp);
    else args.push("--ro-bind", "/dev/null", jp);
  }
  return args;
}

export { winPathToWsl } from "./pathUtils.js";

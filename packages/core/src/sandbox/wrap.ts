// OS-level sandboxing for tool execution. Two layers driven by one
// SandboxConfig: process layer (bash via sandbox-exec/bwrap/WSL) and tool
// layer (assertPathAllowed validates paths before I/O). Pure Node;
// dependency-free; never throws from detection.

import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, parse, resolve } from "node:path";
import {
  buildSandboxUnavailable,
  detectSandboxBackend,
  landlockLauncherCapabilities,
  landlockLauncherPath,
  slirp4netnsPath,
} from "./backend.js";
import { networkDenied, SENSITIVE_READ_PATHS } from "./policy.js";
import type { ResolvedSandbox, SandboxBackend, ShellEnvOptions, WrappedCommand } from "./types.js";

// ---------------------------------------------------------------------------
// Layer 1: process sandbox for bash
// ---------------------------------------------------------------------------

/** Roots to mount read-write. A root that does not exist yet is mounted
 * through its nearest existing ancestor, so the sandboxed process can create
 * it: bwrap refuses to bind a source that is absent. A root whose only existing
 * ancestor is the filesystem root is dropped — binding `/` read-write would
 * hand the whole host to the sandboxed command. */
function bindableRoots(roots: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const root of roots) {
    let candidate = root;
    while (!existsSync(candidate)) {
      const parent = dirname(candidate);
      if (parent === candidate) break;
      candidate = parent;
    }
    if (candidate === parse(candidate).root) continue;
    out.add(candidate);
  }
  return [...out];
}

export function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/** Extract the port from a loopback proxy URL (http://127.0.0.1:PORT). */
function proxyPort(url: string): number | null {
  try {
    const p = Number(new URL(url).port);
    return Number.isInteger(p) && p > 0 ? p : null;
  } catch {
    return null;
  }
}

/**
 * Build the Seatbelt profile. The default is deny-all with an explicit
 * system/toolchain allow list plus the workspace and writable roots; setting
 * `strictReadModel: false` keeps the legacy allow-default blacklist.
 */
export function buildSeatbeltProfile(policy: ResolvedSandbox): string {
  if (policy.strictReadModel) return buildStrictSeatbeltProfile(policy);
  const lines: string[] = [];
  lines.push("(version 1)");
  lines.push("(allow default)");
  // Network policy: "off" → deny all; "proxy" → deny all then re-allow only
  //    the proxy's loopback port (deny all while no proxy is up); "full" →
  //    unrestricted.
  if (networkDenied(policy)) {
    lines.push("(deny network*)");
  } else if (policy.networkPolicy.mode === "proxy") {
    const port = proxyPort(policy.proxyUrl!);
    lines.push("(deny network*)");
    if (port) lines.push(`(allow network-outbound (remote ip "localhost:${port}"))`);
  }
 // Sensitive reads are denied even though default allows reads.
  for (const p of SENSITIVE_READ_PATHS) {
    lines.push(`(deny file-read* (subpath ${JSON.stringify(p)}))`);
  }
  lines.push("(deny file-write*)");
 // Seatbelt matches resolved paths, so a root behind a symlink (/tmp,
 // /var/folders on macOS) must be listed under its real path too.
  const roots = new Set<string>();
  for (const root of policy.writableRoots) {
    roots.add(root);
    try {
      roots.add(realpathSync(root));
    } catch {
      // Not created yet — allow the parent so the OS can mkdir `root`.
      const parent = dirname(root);
      if (parent !== root) roots.add(parent);
    }
  }
  for (const root of roots) {
    lines.push(`(allow file-write* (subpath ${JSON.stringify(root)}))`);
    lines.push(`(allow file-write* (literal ${JSON.stringify(root)}))`);
  }
  // Carve protected metadata (resolved `.git`) back out as read-only, AFTER the
  // writable-root allow so the deny wins for those subpaths. Listed under both
  // the given and realpath'd form (Seatbelt matches resolved paths).
  for (const p of [...policy.protectedSubpaths, ...(policy.controlPaths ?? [])]) {
    const forms = new Set<string>([p]);
    try {
      forms.add(realpathSync(p));
    } catch {
      /* may not resolve — the literal form still applies */
    }
    for (const form of forms) {
      lines.push(`(deny file-write* (subpath ${JSON.stringify(form)}))`);
    }
  }
 // `>/dev/null`, `2>&1 | tee /dev/stderr` etc. are not real writes.
  lines.push(
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") ' +
      '(literal "/dev/stdout") (literal "/dev/stderr") (subpath "/dev/fd"))'
  );
  return lines.join("\n");
}

/** Experimental strict-read Seatbelt profile: `(deny default)` plus an explicit
 * allow list for system/toolchain roots and the workspace. Secrets under
 * SENSITIVE_READ_PATHS stay denied even when a parent root is allowed. */
function buildStrictSeatbeltProfile(policy: ResolvedSandbox): string {
  const lines: string[] = [];
  lines.push("(version 1)");
  lines.push("(deny default)");
  lines.push("(allow process-exec)");
  lines.push("(allow process-fork)");
  lines.push("(allow signal (target same-sandbox))");
  lines.push("(allow process-info* (target same-sandbox))");
  lines.push("(allow sysctl-read)");
  lines.push("(allow mach-lookup)");

  if (networkDenied(policy)) {
    lines.push("(deny network*)");
  } else if (policy.networkPolicy.mode === "proxy") {
    lines.push("(deny network*)");
    const port = proxyPort(policy.proxyUrl!);
    if (port) lines.push(`(allow network-outbound (remote ip "localhost:${port}"))`);
  } else {
    lines.push("(allow network*)");
  }

  const home = homedir();
  const readRoots = new Set<string>([
    "/usr",
    "/bin",
    "/sbin",
    "/System",
    "/Library",
    "/private/etc",
    "/etc",
    "/private/var/db",
    "/private/var/select",
    "/var/select",
    "/private/var/run",
    "/var/run",
    "/private/var/folders",
    "/private/tmp",
    "/private/var/tmp",
    "/tmp",
    "/var/tmp",
    "/dev",
    "/opt/homebrew",
    "/usr/local",
    "/Applications",
    // Toolchain stores/caches that carry code, not credentials. Credential
    // files are carved back out below even when they sit under an allowed root.
    resolve(home, ".npm"),
    resolve(home, ".cache"),
    resolve(home, ".local", "share"),
    resolve(home, ".config"),
    resolve(home, ".nvm"),
    resolve(home, ".pyenv"),
    resolve(home, ".rbenv"),
    resolve(home, ".sdkman"),
    resolve(home, ".gradle"),
    resolve(home, ".m2"),
    resolve(home, ".ivy2"),
    resolve(home, ".go"),
    resolve(home, "go"),
    resolve(home, ".bun"),
    resolve(home, ".cargo"),
    resolve(home, ".rustup"),
    resolve(home, ".deno"),
    resolve(home, "Library", "pnpm"),
    resolve(home, "Library", "Java"),
    resolve(home, "Library", "Caches"),
  ]);
  const writeRoots = new Set<string>();
  for (const root of policy.writableRoots) {
    readRoots.add(root);
    writeRoots.add(root);
    try {
      const real = realpathSync(root);
      readRoots.add(real);
      writeRoots.add(real);
    } catch {
      // Not created yet — allow reads/writes through the parent so mkdir works.
      const parent = dirname(root);
      if (parent !== root) {
        readRoots.add(parent);
        writeRoots.add(parent);
      }
    }
  }
  for (const root of readRoots) {
    lines.push(`(allow file-read* (subpath ${JSON.stringify(root)}))`);
  }
  // Seatbelt checks the root inode itself when resolving a path; without this
  // even `/bin/echo` aborts under `(deny default)`. The symlink parents and
  // git's (non-credential) config are needed for toolchain path resolution.
  lines.push(
    `(allow file-read* (literal "/") (literal "/private") (literal "/var") ` +
      `(literal "/private/var") (literal "/etc") (literal "/Users") ` +
      `(literal ${JSON.stringify(homedir())}) ` +
      `(literal ${JSON.stringify(resolve(homedir(), ".gitconfig"))}))`,
  );
  // realpath() walks every parent component; allow metadata on the parents of
  // the toolchain stores above without opening their contents.
  for (const rel of [".cache", ".local", ".local/share", "Library", ".npm", ".config"]) {
    lines.push(`(allow file-read* (literal ${JSON.stringify(resolve(home, rel))}))`);
  }
  // Login shells source these; they are ordinary user config, not credentials.
  for (const rel of [
    ".zshrc",
    ".zprofile",
    ".zshenv",
    ".zlogin",
    ".bashrc",
    ".bash_profile",
    ".profile",
    ".gitconfig",
  ]) {
    lines.push(`(allow file-read* (literal ${JSON.stringify(resolve(home, rel))}))`);
  }
  // Loader mappings for system/toolchain dylibs and frameworks.
  lines.push(
    '(allow file-map-executable (subpath "/System") (subpath "/usr/lib") ' +
      '(subpath "/Library") (subpath "/opt/homebrew") (subpath "/usr/local"))',
  );
  lines.push("(deny file-write*)");
  for (const root of writeRoots) {
    lines.push(`(allow file-write* (subpath ${JSON.stringify(root)}))`);
    lines.push(`(allow file-write* (literal ${JSON.stringify(root)}))`);
  }
  // Deny reads of credentials/control files even when they sit under an
  // allowed root (deny rules win regardless of order).
  for (const p of [...SENSITIVE_READ_PATHS, ...(policy.controlPaths ?? [])]) {
    for (const form of pathForms(p)) {
      lines.push(`(deny file-read* (subpath ${JSON.stringify(form)}))`);
    }
  }
  // Protected metadata / control files stay read-only.
  for (const p of [...policy.protectedSubpaths, ...(policy.controlPaths ?? [])]) {
    for (const form of pathForms(p)) {
      lines.push(`(deny file-write* (subpath ${JSON.stringify(form)}))`);
    }
  }
  lines.push(
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") ' +
      '(literal "/dev/stdout") (literal "/dev/stderr") (subpath "/dev/fd"))'
  );
  return lines.join("\n");
}

function pathForms(p: string): string[] {
  const forms = new Set<string>([p]);
  try {
    forms.add(realpathSync(p));
  } catch {
    /* may not resolve — the literal form still applies */
  }
  return [...forms];
}
/** Prefix `export`s routing a sandboxed command's HTTP(S) traffic through the
 * loopback allowlist proxy when a "proxy" policy is active and
 * policy.proxyUrl is set; no-op otherwise. `hostOverride` rewrites the proxy
 * host in the exported URLs (enforced bwrap path reaches the host proxy via
 * the slirp gateway address). */
function withProxyEnv(
  command: string,
  policy: ResolvedSandbox,
  hostOverride?: string,
): string {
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
  ].join(" ");
  return `export ${exports}; ${command}`;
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
function privateTmpExports(
  policy: ResolvedSandbox,
  tmpDir: string = policy.privateTmpDir,
): string | null {
  if (policy.tmpWrite !== "private") return null;
  const q = shellQuote(tmpDir);
  return `export TMPDIR=${q} TMP=${q} TEMP=${q}`;
}

function withPrivateTmpEnv(
  command: string,
  policy: ResolvedSandbox,
  tmpDir: string = policy.privateTmpDir,
): string {
  const exports = privateTmpExports(policy, tmpDir);
  return exports ? `${exports}; ${command}` : command;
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
    `mkfifo "$__sb_info" "$__sb_block" "$__sb_ready"`,
    `__sb_cleanup() { [ -n "$__sb_slirp" ] && kill "$__sb_slirp" 2>/dev/null; rm -rf "$__sb_dir"; }`,
    `trap __sb_cleanup EXIT INT TERM`,
    // bwrap: report child-pid on fd 10 (→info FIFO), block inner cmd on fd 11
    // (←block FIFO). Backgrounded so we can wire slirp to its namespace.
    `${bwrapInnerCmd} 10>"$__sb_info" 11<"$__sb_block" & __sb_bwrap=$!`,
    // Read the namespace child-pid bwrap wrote as JSON {"child-pid":N,...}.
    `__sb_json=$(cat "$__sb_info")`,
    `__sb_pid=$(printf '%s' "$__sb_json" | sed -n 's/.*"child-pid":[ ]*\\([0-9][0-9]*\\).*/\\1/p')`,
    `if [ -z "$__sb_pid" ]; then echo ${sq("[sandbox] enforced-proxy: could not read sandbox pid")} >&2; kill "$__sb_bwrap" 2>/dev/null; exit 126; fi`,
    // Start slirp4netns on that pid; --outbound-addr pins egress to host
    // loopback so nothing but the gateway→proxy path is routable. --ready-fd
    // 3 → ready FIFO signals when tap0 is configured.
    `${sq(slirp)} --configure --mtu=65520 --disable-dns --outbound-addr=127.0.0.1 --ready-fd=3 "$__sb_pid" tap0 3>"$__sb_ready" >/dev/null 2>&1 & __sb_slirp=$!`,
    `if ! read __sb_rc <"$__sb_ready"; then echo ${sq("[sandbox] enforced-proxy: slirp4netns failed to start")} >&2; kill "$__sb_bwrap" 2>/dev/null; exit 126; fi`,
    // Release the inner command now that the network stack is up.
    `: >"$__sb_block"`,
    // Wait for the sandboxed command; propagate its exit status.
    `wait "$__sb_bwrap"; __sb_status=$?`,
    `exit "$__sb_status"`,
  ].join("\n");
  // Run the orchestration in its own sh so the traps/FIFOs are self-contained
  // regardless of the caller's persistent shell state.
  return `/bin/sh -c ${sq(script)}`;
}

/** Env var names that look like credentials (case-insensitive substring). */
const SECRET_ENV_NAME = /KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL/i;

function envGlob(pattern: string): RegExp {
  const body = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${body}$`);
}

/** Whether a model-run shell may see `name` under `opts`. */
export function shellEnvAllowed(name: string, opts?: ShellEnvOptions): boolean {
  if (!opts?.excludeSecrets || !SECRET_ENV_NAME.test(name)) return true;
  return (opts.passthrough ?? []).some((p) => envGlob(p).test(name));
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
  return out;
}

export function wrapCommand(
  command: string,
  policy: ResolvedSandbox,
  opts?: {
    /** Test seam: force the backend instead of probing the host. */
    backend?: SandboxBackend;
    /** Test seam: force the slirp4netns path (or null for "absent"). */
    slirpPath?: string | null;
    /** Test seam: force the Landlock launcher path (or null for "absent"). */
    landlockPath?: string | null;
  },
): WrappedCommand {
  if (policy.mode === "off") {
    return { command, sandboxed: false, backend: "none" };
  }
  const backend = opts?.backend ?? detectSandboxBackend();
  // Enforced-proxy bwrap run: give the namespace a userspace network stack
  // (slirp4netns) confined to the loopback proxy. Fail closed if slirp4netns
  // is unavailable.
  const proxyMode = policy.networkPolicy.mode === "proxy" && !!policy.proxyUrl;
  const slirp =
    proxyMode && backend === "bwrap"
      ? opts?.slirpPath !== undefined
        ? opts.slirpPath
        : slirp4netnsPath()
      : null;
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
        warning:
          `[sandbox] WARNING: no OS sandbox available on this host ` +
          `(${process.platform}); command is running UNSANDBOXED. ${unavailable.hint}`,
        unavailable,
      };
    }
    return {
      command: `echo ${shellQuote(
        `[sandbox] denied: sandbox mode "${policy.mode}" is configured but no ` +
          `OS sandbox backend is available on this host. ${unavailable.hint}`
      )} >&2; exit 126`,
      sandboxed: false,
      backend: "none",
      unavailable,
    };
  }
  if (policy.tmpWrite === "private" && !ensurePrivateTmpDir(policy)) {
    return {
      command: `echo ${shellQuote(
        `[sandbox] denied: could not create or verify the project-private temp directory ` +
          `${policy.privateTmpDir}. Set sandbox.tmpWrite="host" to use the host OS temp, ` +
          `or fix the project-state directory permissions.`,
      )} >&2; exit 126`,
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
  if (backend === "landlock") {
    // Landlock is a filesystem jail only — it cannot create a network
    // namespace. A restricted network policy (proxy/off) fails closed rather
    // than silently running with full egress. Only "full" is served.
    if (proxyMode || networkDenied(policy)) {
      const want = `"${policy.networkPolicy.mode}"`;
      return {
        command: `echo ${shellQuote(
          `[sandbox] denied: network mode ${want} cannot be enforced under the ` +
            `Landlock backend (a filesystem jail with no network namespace). ` +
            `Install bubblewrap (+ slirp4netns for proxy egress) to restrict the ` +
            `network, or set the network mode to "full".`,
        )} >&2; exit 126`,
        sandboxed: false,
        backend,
      };
    }
    // The launcher grants write access to writable roots; protected metadata
    // (`.git`) inside a root is re-scoped read-only (same carve as bwrap's
    // --ro-bind over the rw bind).
    const launcher =
      opts?.landlockPath !== undefined ? opts.landlockPath : landlockLauncherPath();
    if (!launcher) {
      const unavailable = buildSandboxUnavailable();
      return {
        command: `echo ${shellQuote(
          `[sandbox] denied: the Landlock backend was selected but no launcher ` +
            `is installed. ${unavailable.hint}`,
        )} >&2; exit 126`,
        sandboxed: false,
        backend: "none",
        unavailable,
      };
    }
    const args: string[] = [launcher];
    for (const root of bindableRoots(policy.writableRoots)) {
      args.push("--rw", root);
    }
    // Carve protected metadata back out as read-only, AFTER the rw grants so the
    // read-only scope wins for those subpaths (parity with the Seatbelt deny and
    // the bwrap --ro-bind override).
    for (const p of [...policy.protectedSubpaths, ...(policy.controlPaths ?? [])]) {
      if (existsSync(p)) args.push("--ro", p);
    }
    const launcherReport = landlockLauncherCapabilities(launcher);
    if (launcherReport?.capabilities.includes("sensitive-read-deny")) {
      for (const p of SENSITIVE_READ_PATHS) args.push("--deny-read", p);
    }
    args.push("--", "/bin/sh", "-c", withPrivateTmpEnv(command, policy));
    return { command: args.map(shellQuote).join(" "), sandboxed: true, backend };
  }
  if (backend === "wsl-bwrap") {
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
    // rewritten through an approved shell command.
    for (const p of policy.protectedSubpaths) {
      const wp = winPathToWsl(p);
      args.push("--ro-bind", wp, wp);
    }
    for (const p of policy.controlPaths ?? []) {
      if (existsSync(p)) {
        const wp = winPathToWsl(p);
        args.push("--ro-bind", wp, wp);
      }
    }
    args.push(...bwrapSensitiveMasks(SENSITIVE_READ_PATHS, winPathToWsl));
    if (networkDenied(policy)) args.push("--unshare-net");
    const inner = `cd ${shellQuote(wslCwd)} || exit 127; ${withPrivateTmpEnv(command, policy, winPathToWsl(policy.privateTmpDir))}`;
    args.push("--", "/bin/sh", "-c", inner);
    return {
      command: args.map(shellQuote).join(" "),
      shell: "wsl.exe",
      shellArgs: ["-e"],
      sandboxed: true,
      backend,
    };
  }
 // bwrap: mount / read-only, re-bind writable roots rw, fresh /dev+/proc.
 // Fail closed: proxy mode without slirp4netns cannot enforce egress — refuse
 // rather than run with full host network.
  if (proxyMode && !slirp) {
    return {
      command: `echo ${shellQuote(
        `[sandbox] denied: network mode "proxy" requires slirp4netns to enforce ` +
          `egress through the loopback proxy on Linux, but slirp4netns is not ` +
          `installed. Install slirp4netns, or set the network mode to "off"/"full".`,
      )} >&2; exit 126`,
      sandboxed: false,
      backend,
    };
  }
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
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
  ];
  if (policy.tmpWrite === "private") {
    args.push("--bind", policy.privateTmpDir, "/tmp");
  }
  for (const root of bindableRoots(policy.writableRoots)) {
    args.push("--bind", root, root);
  }
  // Re-bind protected metadata read-only (after the rw binds, so this wins).
  for (const p of [...policy.protectedSubpaths, ...(policy.controlPaths ?? [])]) {
    if (existsSync(p)) args.push("--ro-bind", p, p);
  }
  args.push(...bwrapSensitiveMasks());
  if (enforcedBwrapProxy && slirp) {
    // Enforced proxy: isolate the network namespace, attach slirp4netns whose
    // only egress is the loopback proxy. bwrap reports its namespace pid on
    // --info-fd (fd 10) and blocks on --block-fd (fd 11) until tap0 is up.
    const innerCmd = withProxyEnv(withPrivateTmpEnv(command, policy), policy, SLIRP_GATEWAY);
    args.push(
      "--unshare-net",
      "--info-fd",
      "10",
      "--block-fd",
      "11",
      "--",
      "/bin/sh",
      "-c",
      innerCmd,
    );
    const bwrapInner = args.map(shellQuote).join(" ");
    return {
      command: buildSlirpOrchestration(bwrapInner, slirp),
      sandboxed: true,
      backend,
    };
  }
  if (networkDenied(policy)) args.push("--unshare-net");
  args.push("--", "/bin/sh", "-c", withPrivateTmpEnv(command, policy));
  const bwrapCmd = args.map(shellQuote).join(" ");
  return { command: bwrapCmd, sandboxed: true, backend };
}

/**
 * bwrap args that hide `SENSITIVE_READ_PATHS` inside the jail (parity with the
 * Seatbelt read denies): a directory is covered by an empty tmpfs, a file by
 * /dev/null. Must follow the rw binds so the mask wins over a writable root
 * that contains it. `toJail` maps a host path to its in-jail path (WSL).
 */
export function bwrapSensitiveMasks(
  paths: string[] = SENSITIVE_READ_PATHS,
  toJail: (p: string) => string = (p) => p,
): string[] {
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

/** Translate a Windows path (C:\foo\bar) to its WSL mount (/mnt/c/foo/bar). */
export function winPathToWsl(p: string): string {
  const m = p.match(/^([A-Za-z]):[\\\/](.*)$/);
  if (!m) return p.replace(/\\/g, "/");
  return `/mnt/${m[1]!.toLowerCase()}/${m[2]!.replace(/\\/g, "/")}`;
}

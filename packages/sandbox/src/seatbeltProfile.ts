// Seatbelt profile generation. SBPL string literals do not interpret \uXXXX
// escapes — control bytes must be emitted raw — so paths go through sbplString
// rather than JSON.stringify (see seatbeltEscaping.test.ts for the machine
// probes backing every escaping decision).

import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { networkDenied, sensitiveReadPathsForJail } from "./policy.js";

import type { ResolvedSandbox } from "@codepilot/contracts/sandbox.js";

/**
 * Seatbelt string literal. JSON.stringify is NOT correct here: it emits \uXXXX
 * for control characters below 0x20, which SBPL does not interpret — the rule
 * then silently matches nothing (measured: a deny on a \x01 path never fires).
 * SBPL understands the classic shorthands and otherwise takes raw bytes, so
 * escape only what is structural and pass everything else through.
 */
export function sbplString(s: string): string {
  return `"${s.replace(/["\\\n\r\t]/g, (c) => {
    if (c === '"') return '\\"';
    if (c === "\\") return "\\\\";
    if (c === "\n") return "\\n";
    if (c === "\r") return "\\r";
    return "\\t";
  })}"`;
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

/** The ssh-agent socket to forward into the sandbox, or null. Forwarding
 * grants signing capability without ever exposing key material — the agent
 * answers challenges over the socket and the keys stay in the host agent.
 * Only worthwhile when the network policy lets ssh actually reach remotes:
 * under "off" nothing can connect, and under "proxy" ssh's direct TCP is
 * blocked by design, so the socket is withheld in both. */
export function sshAgentForwardTarget(policy: ResolvedSandbox): string | null {
  if (networkDenied(policy) || policy.networkPolicy.mode !== "full") return null;
  const sock = process.env.SSH_AUTH_SOCK;
  if (!sock || !existsSync(sock)) return null;
  return sock;
}

/** Literal allow lines for a unix socket and read literals for its ancestor
 * directories up to an already-open root. Seatbelt evaluates the inodes a
 * path resolves through, so traversal of the launchd/tmp chain needs read
 * grants even though only the socket node itself gets write. */
function seatbeltSocketAccess(lines: string[], sock: string): void {
  const forms = new Set<string>([sock]);
  try {
    forms.add(realpathSync(sock));
  } catch {
    /* keep the literal form */
  }
  const ancestors = new Set<string>();
  for (const form of forms) {
    let dir = dirname(form);
    while (dir && dir !== "/" && dir !== dirname(dir)) {
      ancestors.add(dir);
      if (dir === "/tmp" || dir === "/private/tmp" || dir === "/var" || dir === "/private/var") break;
      dir = dirname(dir);
    }
  }
  for (const form of forms) {
    lines.push(`(allow file-read* file-write* (literal ${sbplString(form)}))`);
  }
  for (const dir of ancestors) {
    lines.push(`(allow file-read* (literal ${sbplString(dir)}))`);
  }
}

/** Directories that hold the running interpreter and CI toolchain caches.
 * GitHub macOS runners install Node under ~/hostedtoolcache, outside the
 * static system roots, so a deny-default profile cannot exec it otherwise. */
export function runtimeToolchainRoots(home: string = homedir()): string[] {
  const roots = new Set<string>();
  const add = (p: string | undefined): void => {
    if (!p) return;
    const abs = resolve(p);
    if (!existsSync(abs)) return;
    try {
      roots.add(realpathSync(abs));
    } catch {
      roots.add(abs);
    }
  };
  const execDir = dirname(process.execPath);
  add(execDir);
  if (basename(execDir).toLowerCase() === "bin") add(dirname(execDir));
  add(process.env.RUNNER_TOOL_CACHE);
  add(resolve(home, "hostedtoolcache"));
  add("/Library/Developer/CommandLineTools");
  add("/Library/Frameworks");
  return [...roots];
}

/**
 * Build the Seatbelt profile. The default is host-readable with writes carved
 * back to the workspace and writable roots; `strictReadModel: true` switches
 * reads to deny-all with an explicit system/toolchain allow list.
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
  // Sensitive reads are denied even though default allows reads. Seatbelt
  // matches resolved paths, so list both the logical and realpath forms —
  // otherwise `/tmp` / `/var` symlinks silently bypass the floor.
  for (const p of sensitiveReadPathsForJail()) {
    for (const form of pathForms(p)) {
      lines.push(`(deny file-read* (subpath ${sbplString(form)}))`);
    }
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
      // A root that does not exist yet is inert: enforcement never widens to
      // its ancestors. The literal grant on `root` itself stays, so the moment
      // the directory comes into being the rule applies unchanged.
    }
  }
  for (const root of roots) {
    lines.push(`(allow file-write* (subpath ${sbplString(root)}))`);
    lines.push(`(allow file-write* (literal ${sbplString(root)}))`);
  }
  const agentSock = sshAgentForwardTarget(policy);
  if (agentSock) seatbeltSocketAccess(lines, agentSock);
  // Carve protected metadata (resolved `.git`) back out as read-only, AFTER the
  // writable-root allow so the deny wins for those subpaths. Listed under both
  // the given and realpath'd form (Seatbelt matches resolved paths).
  for (const p of [...policy.protectedSubpaths, ...(policy.controlPaths ?? [])]) {
    const forms = new Set<string>([p]);
    try {
      forms.add(realpathSync(p));
    } catch {
      try {
        forms.add(join(realpathSync(dirname(p)), p.slice(dirname(p).length + 1)));
      } catch {
        /* parent may not resolve either — the literal form still applies */
      }
    }
    for (const form of forms) {
      lines.push(`(deny file-write* (subpath ${sbplString(form)}))`);
      lines.push(`(deny file-write* (literal ${sbplString(form)}))`);
    }
  }
  lines.push('(deny file-write* (regex #"/\\.codepilot(/|$)"))');
  lines.push('(deny file-write* (regex #"/\\.mcp\\.json$"))');
  for (const slice of [policy.scratchDir, policy.privateTmpDir]) {
    if (slice) lines.push(`(allow file-write* (subpath ${sbplString(slice)}))`);
  }
  // `>/dev/null`, `2>&1 | tee /dev/stderr` etc. are not real writes.
  lines.push(
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") ' +
      '(literal "/dev/stdout") (literal "/dev/stderr") (subpath "/dev/fd"))',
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
    ...runtimeToolchainRoots(home),
    // The per-user temp tree — but only this user's own root, not the
    // wholesale `/private/var/folders`: other applications' cache and temp
    // content under it is exactly the read surface the strict model exists
    // to close. Seatbelt evaluates physical paths, and macOS temp roots sit
    // behind the `/var` → `/private/var` symlink — the unresolved form would
    // match nothing. Parent components are literal-allowed by the ancestor pass.
    realpathSync(tmpdir()),
  ]);
  for (const root of policy.readableRoots ?? []) {
    readRoots.add(root);
    try {
      readRoots.add(realpathSync(root));
    } catch {
      /* unresolvable extras stay logical — same rule as writable roots */
    }
  }
  const writeRoots = new Set<string>();
  for (const root of policy.writableRoots) {
    readRoots.add(root);
    writeRoots.add(root);
    try {
      const real = realpathSync(root);
      readRoots.add(real);
      writeRoots.add(real);
    } catch {
      // Inert until it exists — never widened to ancestors (see the legacy
      // profile for the same rule).
    }
  }
  for (const root of readRoots) {
    lines.push(`(allow file-read* (subpath ${sbplString(root)}))`);
  }
  // Seatbelt checks the root inode itself when resolving a path; without this
  // even `/bin/echo` aborts under `(deny default)`. The symlink parents and
  // git's (non-credential) config are needed for toolchain path resolution.
  lines.push(
    `(allow file-read* (literal "/") (literal "/private") (literal "/var") ` +
      `(literal "/private/var") (literal "/etc") (literal "/opt") (literal "/Users") ` +
      `(literal ${sbplString(homedir())}) ` +
      `(literal ${sbplString(resolve(homedir(), ".gitconfig"))}))`,
  );
  // realpath() walks every parent component; allow metadata on the parents of
  // the toolchain stores above without opening their contents.
  for (const rel of [".cache", ".local", ".local/share", "Library", ".npm", ".config"]) {
    lines.push(`(allow file-read* (literal ${sbplString(resolve(home, rel))}))`);
  }
  // Traversal literals for the deep chains the subpath grants cannot reach:
  // a subpath rule opens its tree but not the parents above it, and Seatbelt
  // stats every component while resolving. The user temp root and the
  // writable roots sit arbitrarily deep (per-user `/var/folders` chains,
  // nested project directories), so each parent up to the filesystem root is
  // literal-read here — metadata only, never the siblings' contents.
  const chainLiterals = new Set<string>();
  const openChain = (p: string): void => {
    let dir = dirname(p);
    while (dir && dir !== "/" && dir !== dirname(dir)) {
      chainLiterals.add(dir);
      dir = dirname(dir);
    }
  };
  try {
    openChain(realpathSync(tmpdir()));
  } catch {
    openChain(tmpdir());
  }
  for (const root of writeRoots) openChain(root);
  for (const root of runtimeToolchainRoots(home)) openChain(root);
  if (chainLiterals.size > 0) {
    lines.push(`(allow file-read* ${[...chainLiterals].map((d) => `(literal ${sbplString(d)})`).join(" ")})`);
  }
  // Login shells source these; they are ordinary user config, not credentials.
  for (const rel of [".zshrc", ".zprofile", ".zshenv", ".zlogin", ".bashrc", ".bash_profile", ".profile", ".gitconfig"]) {
    lines.push(`(allow file-read* (literal ${sbplString(resolve(home, rel))}))`);
  }
  // Loader mappings for system/toolchain dylibs and frameworks.
  const mapRoots = ["/System", "/usr/lib", "/Library", "/opt/homebrew", "/usr/local", ...runtimeToolchainRoots(home)];
  lines.push(`(allow file-map-executable ${mapRoots.map((p) => `(subpath ${sbplString(p)})`).join(" ")})`);
  lines.push("(deny file-write*)");
  for (const root of writeRoots) {
    lines.push(`(allow file-write* (subpath ${sbplString(root)}))`);
    lines.push(`(allow file-write* (literal ${sbplString(root)}))`);
  }
  // Deny reads of credentials/control files even when they sit under an
  // allowed root (deny rules win regardless of order).
  for (const p of [...sensitiveReadPathsForJail(), ...(policy.controlPaths ?? [])]) {
    for (const form of pathForms(p)) {
      lines.push(`(deny file-read* (subpath ${sbplString(form)}))`);
    }
  }
  // Protected metadata / control files stay read-only.
  for (const p of [...policy.protectedSubpaths, ...(policy.controlPaths ?? [])]) {
    for (const form of pathForms(p)) {
      lines.push(`(deny file-write* (subpath ${sbplString(form)}))`);
      lines.push(`(deny file-write* (literal ${sbplString(form)}))`);
    }
  }
  lines.push('(deny file-write* (regex #"/\\.codepilot(/|$)"))');
  lines.push('(deny file-write* (regex #"/\\.mcp\\.json$"))');
  for (const slice of [policy.scratchDir, policy.privateTmpDir]) {
    if (!slice) continue;
    for (const form of pathForms(slice)) {
      lines.push(`(allow file-read* (subpath ${sbplString(form)}))`);
      lines.push(`(allow file-write* (subpath ${sbplString(form)}))`);
    }
  }
  const agentSockStrict = sshAgentForwardTarget(policy);
  if (agentSockStrict) seatbeltSocketAccess(lines, agentSockStrict);
  lines.push(
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") ' +
      '(literal "/dev/stdout") (literal "/dev/stderr") (subpath "/dev/fd"))',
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

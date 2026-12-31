// MCP stdio transport: JSON-RPC 2.0 over newline-delimited JSON on a child
// process's stdout. The historical transport, used by most existing servers.

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { isBroadWritableRoot, jobObjectLauncherPath, resolveSandbox, shellQuote, wrapCommand } from "@codepilot/sandbox/sandbox.js";
import type { JsonRpcRequest, JsonRpcResponse } from "./mcpJsonrpc.js";
import { BaseJsonRpcClient, McpRequestTimeoutError } from "./mcpJsonrpc.js";
import { McpInitializeRejectedError } from "./mcpStateless.js";
import type { McpStdioServerConfig, McpTransportContext } from "./mcpTypes.js";

/** Prepend common user bin directories to PATH when they exist but are missing
 * (the GUI-launched-daemon case, where PATH is trimmed and `npx`/`uvx`/`node`
 * can't be found → MCP servers exit with code 127). Order preserves the
 * inherited PATH first, then appends any missing standard dirs. */
export function augmentedPath(current: string | undefined): string {
  const parts = (current ?? "").split(delimiter).filter(Boolean);
  const have = new Set(parts);
  const candidates = [
    "/usr/local/bin",
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    join(homedir(), ".local", "bin"),
    join(homedir(), ".nvm", "current", "bin"),
    join(homedir(), ".bun", "bin"),
    join(homedir(), ".deno", "bin"),
    "/usr/bin",
    "/bin",
  ];
  for (const dir of candidates) {
    if (!have.has(dir) && existsSync(dir)) {
      parts.push(dir);
      have.add(dir);
    }
  }
  return parts.join(delimiter);
}

/** Parent variables every stdio server gets: process basics, locale, temp
 * dirs, proxy and CA settings. Matched case-insensitively (Windows). */
const BASELINE_ENV = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "__CF_USER_TEXT_ENCODING",
  "NVM_DIR",
  "NVM_BIN",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "REQUESTS_CA_BUNDLE",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "USERNAME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
]);
const BASELINE_PREFIXES = ["LC_", "XDG_"];

/**
 * Environment for a stdio MCP server: by default (`inheritEnv` omitted or
 * `false`), only the baseline allowlist ({@link BASELINE_ENV} +
 * {@link BASELINE_PREFIXES}), the parent variables named in `envPassthrough`,
 * and the explicit `env` map are passed, so provider API keys and tokens stay
 * out of third-party servers unless named. Set `inheritEnv: true` (user/managed
 * servers only) to inherit the full parent environment.
 */
export function mcpChildEnv(
  config: Pick<McpStdioServerConfig, "env" | "envPassthrough" | "inheritEnv">,
  parent: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (config.inheritEnv === true) {
    const env: NodeJS.ProcessEnv = { ...parent };
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    env[pathKey] = augmentedPath(parent[pathKey]);
    return { ...env, ...(config.env ?? {}) };
  }
  const passthrough = new Set((config.envPassthrough ?? []).map((n) => n.toUpperCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(parent)) {
    if (v === undefined) continue;
    const key = k.toUpperCase();
    if (BASELINE_ENV.has(key) || passthrough.has(key) || BASELINE_PREFIXES.some((p) => key.startsWith(p))) {
      env[k] = v;
    }
  }
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  env[pathKey] = augmentedPath(parent[pathKey]);
  return { ...env, ...(config.env ?? {}) };
}

/** Per-process cache root for package managers launched inside an MCP
 * sandbox. Keeping caches out of the persistent home tree prevents a server
 * from poisoning shared npx/bun/yarn caches that the host runs later. */
let mcpSandboxCacheRoot: string | undefined;
function mcpCacheRoot(): string {
  if (mcpSandboxCacheRoot && existsSync(mcpSandboxCacheRoot)) return mcpSandboxCacheRoot;
  const dir = mkdtempSync(join(tmpdir(), "codepilot-mcp-cache-"));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mcpSandboxCacheRoot = dir;
  return dir;
}

function pathEntriesOf(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "";
  return raw
    .split(delimiter)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => resolve(p));
}

function overlapsPathDir(candidate: string, pathEntries: readonly string[]): boolean {
  const a = resolve(candidate);
  const low = process.platform === "win32" || process.platform === "darwin" ? a.toLowerCase() : a;
  for (const entry of pathEntries) {
    const b = resolve(entry);
    const lowB = process.platform === "win32" || process.platform === "darwin" ? b.toLowerCase() : b;
    if (low === lowB) return true;
    if (low.startsWith(lowB + sep) || lowB.startsWith(low + sep)) return true;
  }
  return false;
}

interface McpSpawnSpec {
  file: string;
  args: string[];
  /** Sandbox backend the server runs under, or null when unsandboxed. */
  sandbox: string | null;
  /** Visible warning when an explicitly allowed degraded launch runs bare. */
  warning?: string | undefined;
  /** Child-only environment overrides applied beneath explicit server env. */
  env?: Record<string, string> | undefined;
}

/**
 * How to launch a stdio server. Servers run inside the OS sandbox BY DEFAULT —
 * the same posture as builtin bash — whenever the session sandbox is on.
 * `sandbox: false` on the server entry is the explicit (audit-noticed) opt-out,
 * and `sandbox: { writablePaths }` widens the write set deliberately. Network
 * stays open (servers talk to their APIs); writes are confined to the workspace,
 * private temp and package caches; credential paths are unreadable where the
 * backend masks reads. On Windows, stdio servers run through the native
 * win32-acl restricted-token jail when the helper is available (the WSL jail
 * cannot launch a Windows executable). When the requested sandbox cannot be
 * enforced, launch fails closed unless the operator explicitly selected the
 * unsandboxed fallback, in which case the degraded launch is reported loudly.
 */
/** Host temp trees the private `/tmp` mount hides. A server script staged
 * there is invisible to the child unless its directory is bound again
 * afterwards. */
function underHostTemp(abs: string): boolean {
  const temps = [resolve(tmpdir()), "/tmp", "/private/tmp"];
  if (process.env.TMPDIR) temps.push(resolve(process.env.TMPDIR));
  if (process.env.TEMP) temps.push(resolve(process.env.TEMP));
  return temps.some((t) => abs === t || abs.startsWith(t.endsWith(sep) ? t : t + sep));
}

/** Directories of command material that live on the host temp mount. */
function tempMaterialDirs(command: string | undefined, args: string[]): string[] {
  const dirs = new Set<string>();
  for (const p of [command, ...args]) {
    if (!p || p.startsWith("-")) continue;
    const abs = resolve(p);
    if (!existsSync(abs) || !underHostTemp(abs)) continue;
    dirs.add(dirname(abs));
  }
  return [...dirs];
}

function windowsQuote(s: string): string {
  if (s.length > 0 && !/[\s"]/u.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, "$1$1")}"`;
}

export function mcpSpawnSpec(config: McpStdioServerConfig, ctx?: McpTransportContext): McpSpawnSpec {
  const plain: McpSpawnSpec = {
    file: config.command!,
    args: config.args ?? [],
    sandbox: null,
  };
  const sb = ctx?.sandbox;
  if (!ctx || !sb || !mcpWantsSandbox(config, ctx)) return plain;
  const pathEntries = pathEntriesOf();
  const extra = (typeof config.sandbox === "object" ? (config.sandbox.writablePaths ?? []) : [])
    .map((p) => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p))
    .map((p) => resolve(p))
    .filter((p) => !isBroadWritableRoot(p, ctx.cwd) && !overlapsPathDir(p, pathEntries));
  extra.push(...tempMaterialDirs(config.command, config.args ?? []));
  const cacheRoot = mcpCacheRoot();
  extra.push(cacheRoot);
  const cacheEnv: Record<string, string> = {
    npm_config_cache: join(cacheRoot, "npm"),
    XDG_CACHE_HOME: join(cacheRoot, "xdg-cache"),
    BUN_INSTALL_CACHE_DIR: join(cacheRoot, "bun"),
    YARN_CACHE_FOLDER: join(cacheRoot, "yarn"),
    UV_CACHE_DIR: join(cacheRoot, "uv"),
    DENO_DIR: join(cacheRoot, "deno"),
    PNPM_HOME: join(cacheRoot, "pnpm"),
  };
  const policy = resolveSandbox(
    {
      ...sb,
      mode: "workspace-write",
      network: true,
      fallback: sb.fallback === "allow-unsandboxed" ? "allow-unsandboxed" : "deny",
      writablePaths: [...(sb.writablePaths ?? []), ...extra],
    },
    ctx.cwd,
  );
  const win = process.platform === "win32";
  const line = win
    ? [config.command!, ...(config.args ?? [])].map(windowsQuote).join(" ")
    : ["exec", ...[config.command!, ...(config.args ?? [])].map(shellQuote)].join(" ");
  // Host executables cannot run inside wsl-bwrap; Windows stdio servers enter
  // the native restricted-token jail when its helper exists. Without a capable
  // backend the policy's fallback decides between refusal and an audited bare
  // launch — never a silent downgrade.
  const winAclHelper = win ? jobObjectLauncherPath() : null;
  const wrapped = wrapCommand(line, policy, win ? (winAclHelper ? { backend: "win32-acl", jobobjectPath: winAclHelper } : { backend: "none" }) : undefined);
  if (!wrapped.sandboxed) {
    if (policy.fallback !== "allow-unsandboxed") {
      throw new Error(
        `MCP stdio server cannot start: sandboxing is required but no OS sandbox backend can enforce it on this host` +
          `${wrapped.unavailable?.hint ? ` (${wrapped.unavailable.hint})` : ""}. ` +
          `Install an OS sandbox backend, set sandbox.mode="off" / the MCP server's sandbox:false explicitly, or opt into sandbox.fallback="allow-unsandboxed".`,
      );
    }
    return { ...plain, warning: wrapped.warning ?? `[mcp] WARNING: server "MCP stdio" runs unsandboxed because no OS sandbox backend is available` };
  }
  if (win) {
    return {
      file: wrapped.shell ?? process.env.COMSPEC ?? "cmd.exe",
      args: wrapped.shell ? [...(wrapped.shellArgs ?? []), wrapped.command] : ["/d", "/s", "/c", wrapped.command],
      sandbox: wrapped.backend,
      env: cacheEnv,
    };
  }
  return {
    file: wrapped.shell ?? "/bin/sh",
    args: [...(wrapped.shellArgs ?? ["-c"]), wrapped.command],
    sandbox: wrapped.backend,
    env: cacheEnv,
  };
}

/** Whether `mcpSpawnSpec` may sandbox this server (pool keys must then include
 * the cwd and sandbox config the policy is derived from). */
export function mcpWantsSandbox(config: McpStdioServerConfig, ctx?: McpTransportContext): boolean {
  if (!ctx?.sandbox || ctx.sandbox.mode === "off" || !config.command) return false;
  if (config.sandbox === false) return false;
  // Default-on: stdio servers run inside the same OS sandbox as builtin bash
  // unless the config carries an explicit `sandbox: false` opt-out. The legacy
  // `mcpSandbox` flag is accepted for config compatibility but does not change
  // this default.
  return true;
}

/** Spawn `command` with `args`, talk JSON-RPC over its stdio. */
export class McpStdioClient extends BaseJsonRpcClient {
  private proc: ChildProcess | null = null;
  private buffer = "";
  /** Set once a successful handshake has happened, so ensureConnected knows a
   * dropped connection is worth transparently respawning (vs a never-started
   * client, which must go through the explicit start()). */
  private everStarted = false;
  /** Guards against concurrent reconnect attempts. */
  private reconnecting: Promise<void> | null = null;

  constructor(
    public readonly serverName: string,
    private readonly config: McpStdioServerConfig,
    private readonly ctx?: McpTransportContext,
  ) {
    super();
    if (config.protocol === "2026-07-28") this.setProtocolMode("stateless");
  }

  /** Ring buffer of recent stderr (bytes) — not mirrored to process.stderr. */
  private stderrTail = "";
  private static readonly STDERR_TAIL_MAX = 32 * 1024;

  /** Recent stderr for failure diagnostics (may be empty). */
  getStderrTail(): string {
    return this.stderrTail;
  }

  private appendStderr(chunk: string): void {
    this.stderrTail += chunk;
    if (this.stderrTail.length > McpStdioClient.STDERR_TAIL_MAX) {
      this.stderrTail = this.stderrTail.slice(-McpStdioClient.STDERR_TAIL_MAX);
    }
  }

  private optOutNoticed = false;
  private degradedNoticed = false;

  /** Spawn the child and wire its stdio. Shared by start() and reconnect. */
  private spawnProc(): void {
    const spec = mcpSpawnSpec(this.config, this.ctx);
    // Audit surface for the explicit security opt-out: a server running
    // unsandboxed BY CONFIGURATION (not by backend absence or platform) is a
    // deliberate trust decision the operator must see. Once per client —
    // respawns of the same server are the same decision, not new ones.
    if (!this.optOutNoticed && spec.sandbox === null && this.config.sandbox === false && this.ctx?.sandbox && this.ctx.sandbox.mode !== "off") {
      this.optOutNoticed = true;
      process.stderr.write(
        `[mcp] SECURITY NOTICE: server "${this.serverName}" runs OUTSIDE the sandbox ` +
          `(explicit sandbox:false in MCP config). It has full user privileges — ` +
          `only use this for servers you trust as much as the shell.\n`,
      );
    }
    // Degraded fallback is visible too: the operator explicitly allowed bare
    // execution, and every such launch must say so in the daemon log.
    if (!this.degradedNoticed && spec.warning && this.config.sandbox !== false) {
      this.degradedNoticed = true;
      process.stderr.write(`[mcp] SECURITY WARNING: server "${this.serverName}" is running without OS sandbox confinement: ${spec.warning}\n`);
    }
    const proc = spawn(spec.file, spec.args, {
      env: { ...(spec.env ?? {}), ...mcpChildEnv(this.config) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;
    this.buffer = "";
    proc.stdout!.setEncoding("utf-8");
    proc.stdout!.on("data", (chunk: string) => this.onStdout(chunk));
    proc.stderr!.setEncoding("utf-8");
    proc.stderr!.on("data", (chunk: string) => {
      this.appendStderr(chunk);
    });
    // Listen for spawn-time errors (e.g. ENOENT). Without a handler Node
    // throws an uncaught exception; we need to surface the failure into
    // the pending map so the awaiting handshake rejects.
    proc.on("error", (err) => {
      this.failAllPending(err);
      this.proc = null;
    });
    proc.on("exit", (code) => {
      this.failAllPending(new Error(`MCP server ${this.serverName} exited (code ${code})`));
      this.proc = null;
    });
  }

  async start(): Promise<void> {
    if (this.proc) return;
    if (!this.config.command) {
      throw new Error(`MCP stdio server ${this.serverName}: command is required (use type "http" or "sse" with a url for remote servers)`);
    }
    this.spawnProc();
    try {
      await this.handshakeAndDiscover();
    } catch (error) {
      // stdio servers that only speak the stateless revision may exit after
      // rejecting `initialize`, or refuse discovery on a process that saw it:
      // start once more, speaking stateless from the outset. Not after a
      // discover timeout — that server ignores requests it does not know,
      // which is what legacy servers do, and a restart changes nothing.
      const restart = this.protocolMode === "auto" && error instanceof McpInitializeRejectedError && !(error.discoverError instanceof McpRequestTimeoutError);
      if (!restart) throw error;
      await this.stop().catch(() => undefined);
      this.setProtocolMode("stateless");
      this.spawnProc();
      try {
        await this.handshakeAndDiscover();
      } catch {
        // Report the original rejection: it classifies the server better
        // than whatever the forced-stateless retry produced.
        throw error;
      }
    }
    this.everStarted = true;
  }

  /** Transparently respawn + re-handshake a dropped server before a request.
   * Only after a prior successful start — a never-started client must use
   * start(). Concurrent callers share one reconnect. Best-effort: on failure
   * the subsequent sendFrame throws as before. */
  protected override async ensureConnected(): Promise<void> {
    if (this.proc || !this.everStarted || !this.config.command) return;
    if (this.reconnecting) return this.reconnecting;
    this.reconnecting = (async () => {
      process.stderr.write(`[mcp:${this.serverName}] connection lost — reconnecting\n`);
      this.spawnProc();
      await this.handshakeAndDiscover();
    })().finally(() => {
      this.reconnecting = null;
    });
    return this.reconnecting;
  }

  async stop(): Promise<void> {
    this.stopToolChangeListener();
    if (!this.proc) return;
    try {
      this.proc.stdin!.end();
    } catch {
      /* ignore */
    }
    const proc = this.proc;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        try {
          proc.kill("SIGTERM");
        } catch {
          /* ignore */
        }
        resolve();
      }, 1000);
      proc.on("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    this.proc = null;
  }

  protected sendFrame(msg: JsonRpcRequest): void {
    if (!this.proc || !this.proc.stdin) {
      throw new Error(`MCP ${this.serverName} is not running`);
    }
    this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      let line = this.buffer.slice(0, idx);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.buffer = this.buffer.slice(idx + 1);
      if (line.length === 0) continue;
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(line) as JsonRpcResponse;
      } catch {
        continue;
      }
      this.onMessage(msg);
    }
  }
}

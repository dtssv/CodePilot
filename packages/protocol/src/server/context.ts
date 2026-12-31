import type { FSWatcher } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, relative, resolve, sep } from "node:path";
import type { AgentMode, PermissionMode, RemoteGrant, Session } from "@codepilot/core";
import { normalizeCwd } from "@codepilot/core";
import { normalizeInputPath, parseReference } from "../paths.js";
import { ErrorCode, Peer, RpcError } from "../rpc.js";
import type { TerminalHost } from "../terminalHost.js";

/** Capability set advertised by {@link registerServer} on initialize. */
export type ServerCapabilities = {
  tools: string[];
  providers: string[];
  modes: AgentMode[];
  config?: boolean | undefined;
  setModel?: boolean | undefined;
  workspacePick?: boolean | undefined;
  remoteControl?: boolean | undefined;
  git?: boolean | undefined;
  /** Fine-grained feature advertisement: absent key = unsupported. */
  features?: Record<string, boolean> | undefined;
};

export interface ServerContext {
  peer: Peer;
  sessions: Map<string, Session>;
  defaultCwd: string;
  /** Client-supplied default mode; when absent the loaded config decides. */
  defaultPermissionMode?: PermissionMode | undefined;
  configProfile?: string | undefined;
  configPatch?: Record<string, unknown> | undefined;
  capabilities: ServerCapabilities;
  /** Capabilities the client declared in initialize; `{}` before/without
   * declaration. Read through clientAcceptsPrompts()-style helpers — absence
   * preserves legacy behavior. */
  clientCapabilities: Record<string, boolean>;
  initialized: boolean;
  /** At most one workspace watcher per connection (re-watch replaces). */
  watcher?:
    | {
        watcher: FSWatcher;
        debounce?: ReturnType<typeof setTimeout> | undefined;
        kinds: Set<"rename" | "change">;
        path: string;
      }
    | undefined;
  /** Per-connection event subscriptions, keyed by session id. Each client
   * connection subscribes independently so several clients can follow the
   * same live session at once (and a reconnect re-subscribes cleanly). */
  sessionSubs: Map<string, () => void>;
  /** Present when this connection authenticated via QR remote grant. */
  remoteGrant?: RemoteGrant | undefined;
  /** Daemon identity recorded in each session's write-lease lock file so a
   * second opener can be redirected to attach here. */
  lockIdentity?:
    | {
        host?: string | undefined;
        url?: string | undefined;
        token?: string | undefined;
      }
    | undefined;
  /** Interactive PTYs owned by this connection. */
  terminals: TerminalHost;
  /** Ask the hosting daemon process to shut down gracefully (local only). */
  requestShutdown?: (() => void) | undefined;
  /** In-flight inline completions keyed by the client's opaque requestId, so a
   * `completion/cancel` notification can abort the upstream model call instead
   * of letting a discarded completion keep burning tokens. */
  completionAborts: Map<string, AbortController>;
}

export const WORKSPACE_MAX_BYTES = 512 * 1024;

export function assertInitialized(ctx: ServerContext): void {
  if (!ctx.initialized) {
    throw new RpcError(ErrorCode.InvalidRequest, "initialize must be called first");
  }
}

export function requireSession(ctx: ServerContext, sessionId: string): Session {
  const session = ctx.sessions.get(sessionId);
  if (!session) {
    throw new RpcError(ErrorCode.SessionNotFound, `unknown session: ${sessionId}`);
  }
  assertSessionCwdInGrantScope(ctx, session);
  return session;
}

/** Enforce that a session belongs to a workspace a scoped remote grant
 * authorizes. Local connections are unaffected. */
export function assertSessionCwdInGrantScope(ctx: ServerContext, session: Session): void {
  const grant = ctx.remoteGrant;
  if (!grant) return;
  if (grant.sessionId && grant.sessionId !== session.id) {
    throw new RpcError(ErrorCode.InvalidRequest, "remote grant does not authorize this session");
  }
  const cwd = session.cwd;
  if (!cwd || typeof cwd !== "string" || !cwd.trim() || !grantAllowedCwds(grant).has(normalizeCwd(cwd))) {
    throw new RpcError(ErrorCode.InvalidRequest, "remote grant does not authorize this workspace");
  }
}

/** Normalized set of workspaces a remote grant authorizes. */
export function grantAllowedCwds(grant: RemoteGrant): Set<string> {
  const list = grant.cwds && grant.cwds.length > 0 ? grant.cwds : [grant.cwd];
  return new Set(list.filter((c): c is string => !!c).map((c) => normalizeCwd(c)));
}

/**
 * Enforce that a scoped remote grant may only act on an authorized workspace
 * (no-op for local). Checked at every cwd entry point, not just `session/list`,
 * so a remote client can't target an arbitrary directory outside its grant.
 */
export function assertCwdInGrantScope(ctx: ServerContext, cwd: string | undefined): void {
  const grant = ctx.remoteGrant;
  if (!grant) return;
  // An omitted cwd falls back to ctx.defaultCwd, which a remote connection
  // initializes to a granted workspace. Explicit blank or foreign paths must
  // never resolve through the host process cwd instead.
  if (cwd === undefined) return;
  if (typeof cwd !== "string" || !cwd.trim()) {
    throw new RpcError(ErrorCode.InvalidRequest, "remote grant does not authorize this workspace");
  }
  const allowed = grantAllowedCwds(grant);
  if (!allowed.has(normalizeCwd(cwd))) {
    throw new RpcError(ErrorCode.InvalidRequest, "remote grant does not authorize this workspace");
  }
}

export function workspacePath(
  ctx: ServerContext,
  input: string | undefined,
  cwd?: string,
  opts?: { allowOutside?: boolean | undefined },
): { abs: string; rel: string } {
  // Strip trailing `:line[:col]` (grep / model cites) so open/read never treat
  // `foo.ts:79` as a literal filename, then repair platform forms the OS
  // resolver cannot interpret (git-bash `/d/…` drive paths on Windows, a
  // leading `~`) — both are shapes shell output teaches the model to copy.
  const rel = input
    ? normalizeInputPath(parseReference(input).path, {
        platform: process.platform,
        homedir: homedir(),
      })
    : ".";
  // A remote grant may only read/list against an authorized workspace root.
  assertCwdInGrantScope(ctx, cwd);
  // Prefer an explicit workspace root (the folder the client has open) over
  // the daemon's process cwd, so file/folder paths resolve against the active
  // workspace in multi-workspace setups.
  const root = cwd && cwd.trim() ? resolve(cwd) : resolve(ctx.defaultCwd);
  const abs = resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + sep)) {
    // Read-only callers (preview / stat / resolve) may point outside the
    // workspace: the agent can legitimately write to delivery roots or
    // approved out-of-workspace targets, and a file it wrote must be viewable.
    // The local token is the boundary — a session can already read anything
    // via bash — while a scoped remote grant stays confined by the assert
    // above, so the escape hatch is refused for it.
    if (!opts?.allowOutside || ctx.remoteGrant) {
      throw new RpcError(ErrorCode.InvalidRequest, "workspace path escapes cwd");
    }
    // Display outside paths as-is rather than a "../.." ladder.
    return { abs, rel: abs };
  }
  return { abs, rel: (relative(root, abs) || ".").replaceAll("\\", "/") };
}

/** Resolve the git working directory: explicit workspace cwd over daemon cwd.
 * Also enforces the remote-grant scope — git RPCs can read and mutate a repo,
 * so a scoped phone must not run them against an unauthorized workspace. */
export function gitCwd(ctx: ServerContext, cwd?: string): string {
  assertCwdInGrantScope(ctx, cwd);
  return cwd && cwd.trim() ? resolve(cwd) : resolve(ctx.defaultCwd);
}

function realPathKey(path: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? path.toLowerCase() : path;
}

/** Resolve the nearest existing ancestor (or the target itself), rejecting a
 * dangling symlink so a later write cannot create its target outside the tree. */
async function resolvePathForGrant(abs: string): Promise<string> {
  let probe = abs;
  for (;;) {
    let linkInfo: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      linkInfo = await lstat(probe);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new RpcError(ErrorCode.InvalidRequest, "workspace path is not accessible");
      }
    }
    if (linkInfo) {
      try {
        return await realpath(probe);
      } catch {
        throw new RpcError(ErrorCode.InvalidRequest, "workspace path resolves outside the remote grant");
      }
    }
    const parent = dirname(probe);
    if (parent === probe) {
      throw new RpcError(ErrorCode.InvalidRequest, "workspace path resolves outside the remote grant");
    }
    probe = parent;
  }
}

/** A scoped remote grant must not escape its workspace through a symlink.
 * Resolves both the target (or its nearest existing ancestor for new files)
 * and every authorized root before checking containment. */
export async function assertWorkspaceRealPathInGrantScope(ctx: ServerContext, cwd: string | undefined, abs: string): Promise<void> {
  const grant = ctx.remoteGrant;
  if (!grant) return;
  assertCwdInGrantScope(ctx, cwd);
  const realTarget = await resolvePathForGrant(abs);
  const roots = grant.cwds && grant.cwds.length > 0 ? grant.cwds : [grant.cwd];
  const key = realPathKey(realTarget);
  for (const root of roots) {
    if (!root) continue;
    let realRoot: string;
    try {
      realRoot = await realpath(resolve(root));
    } catch {
      realRoot = resolve(root);
    }
    const rootKey = realPathKey(realRoot);
    if (key === rootKey || key.startsWith(rootKey.endsWith(sep) ? rootKey : rootKey + sep)) return;
  }
  throw new RpcError(ErrorCode.InvalidRequest, "workspace path resolves outside the remote grant");
}

// OS jail for the isolated plugin worker. File writes and network follow the
// plugin's declared permissions; a missing OS backend refuses to start rather
// than running the worker with host privileges.

import { dirname } from "node:path";

import { jobObjectLauncherPath } from "@codepilot/sandbox/backend.js";
import { resolveSandbox } from "@codepilot/sandbox/policyResolve.js";
import { shellQuote, wrapCommand } from "@codepilot/sandbox/wrap.js";
import type { PluginPermission } from "./types.js";

export interface PluginWorkerIsolation {
  /** Workspace the plugin is running against. Defaults to `process.cwd()`. */
  cwd?: string | undefined;
  /** Staged plugin root the worker must be able to read. */
  pluginRoot?: string | undefined;
  /** Manifest permissions that authorize file writes and network. */
  permissions?: readonly PluginPermission[] | undefined;
}

export interface PluginWorkerSpawnSpec {
  file: string;
  args: string[];
}

function windowsQuote(s: string): string {
  if (s.length > 0 && !/[\s"]/u.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, "$1$1")}"`;
}

/** Wrap `node worker.js` in the host OS sandbox. Throws when the jail cannot
 * be applied — isolated plugins never fall back to an unsandboxed process. */
export function pluginWorkerSpawnSpec(workerPath: string, isolation: PluginWorkerIsolation = {}): PluginWorkerSpawnSpec {
  const cwd = isolation.cwd ?? process.cwd();
  const permissions = isolation.permissions ?? [];
  const fileWrite = permissions.includes("fileWrite");
  const network = permissions.includes("network");
  const pluginRoot = isolation.pluginRoot ?? dirname(workerPath);
  const policy = resolveSandbox(
    {
      mode: fileWrite ? "workspace-write" : "read-only",
      network: network ? "full" : "off",
      fallback: "deny",
      readablePaths: [pluginRoot, dirname(workerPath)],
    },
    cwd,
  );
  if (!fileWrite) {
    // `resolveSandbox` always lists cwd as a writable root for bash. A plugin
    // that did not declare fileWrite must not inherit that grant.
    const keep = new Set([policy.privateTmpDir, policy.scratchDir].filter((p): p is string => typeof p === "string" && p.length > 0));
    policy.writableRoots = policy.writableRoots.filter((root) => keep.has(root));
  }
  const win = process.platform === "win32";
  const helper = win ? jobObjectLauncherPath() : null;
  if (win && !helper) {
    throw new Error("plugin worker sandbox unavailable on Windows: codepilot-jobobject helper is not installed");
  }
  const line = win ? [process.execPath, workerPath].map(windowsQuote).join(" ") : ["exec", shellQuote(process.execPath), shellQuote(workerPath)].join(" ");
  // Host node.exe cannot run inside wsl-bwrap; Windows workers always use the
  // native restricted-token jail and fail closed when its helper is absent.
  const wrapped = wrapCommand(line, policy, win && helper ? { backend: "win32-acl", jobobjectPath: helper } : undefined);
  if (!wrapped.sandboxed) {
    throw new Error(`plugin worker sandbox unavailable: ${wrapped.warning ?? wrapped.command}`);
  }
  if (win) {
    return {
      file: wrapped.shell ?? process.env.COMSPEC ?? "cmd.exe",
      args: wrapped.shell ? [...(wrapped.shellArgs ?? []), wrapped.command] : ["/d", "/s", "/c", wrapped.command],
    };
  }
  return {
    file: wrapped.shell ?? "/bin/sh",
    args: [...(wrapped.shellArgs ?? ["-c"]), wrapped.command],
  };
}

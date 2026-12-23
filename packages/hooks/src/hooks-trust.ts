// Hook trust: hash-based review before running side-effecting hooks.
// `command` (shell) and `http` (POST payload to URL) handlers reach arbitrary
// config-specified targets, so each unique trust subject (SHA-256) must be
// approved before running. Approved hashes persist to
// `.codepilot/hook_trust.json`; unapproved hooks are skipped (fail-safe).
// `mcp_tool`/`prompt`/`agent` are exempt (vetted elsewhere).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { HookEntry } from "./hooks.js";

/** Compute the SHA-256 hash of a trust subject (command string or http target). */
export function hashCommand(command: string): string {
  return createHash("sha256").update(command).digest("hex");
}

/**
 * The canonical string a hook is trusted *as*: command hooks by exact command,
 * http hooks by method+URL+sorted headers (headers can carry auth/redirect).
 * Returns null for exempt types. One source so isTrusted/approval/UI agree.
 */
export function trustSubject(hook: HookEntry): string | null {
  if (hook.command) return hook.command;
  if (hook.http) {
    const headers = hook.httpHeaders ?? {};
    const headerPart = Object.keys(headers)
      .sort()
      .map((k) => `${k}:${headers[k]}`)
      .join("\n");
    return `http POST ${hook.http}${headerPart ? `\n${headerPart}` : ""}`;
  }
  return null;
}

const INTERPRETERS = new Set([
  "bash", "sh", "zsh", "dash", "python", "python3", "node", "deno", "bun", "ruby", "perl",
]);

/** Extract script-file references from a shell command: the executable itself
 * when invoked by path, plus arguments following a known interpreter. Shell
 * metacharacters make full parsing impossible — this is deliberately
 * over-inclusive (a false positive binds more content, never less). */
export function scriptReferences(command: string): string[] {
  const tokens = command.split(/\s+/).filter(Boolean);
  const refs: string[] = [];
  let interpreterSeen = false;
  for (let i = 0; i < tokens.length; i++) {
    const clean = tokens[i]!.replace(/^["']|["']$/g, "");
    const base = clean.split("/").pop() ?? clean;
    if (INTERPRETERS.has(base)) {
      interpreterSeen = true;
      continue;
    }
    if (i === 0 && clean.includes("/")) {
      refs.push(clean);
      continue;
    }
    if (
      interpreterSeen &&
      !clean.startsWith("-") &&
      (clean.includes("/") || /\.(sh|py|js|mjs|cjs|ts|rb|pl)$/.test(clean))
    ) {
      refs.push(clean);
    }
  }
  return refs;
}

/** Bind the trust subject to the CURRENT content of every script file the
 * command references. Approving `bash deploy.sh` must not silently cover a
 * deploy.sh rewritten after approval — the approved hash binds the bytes the
 * reviewer saw, and any drift revokes the trust (fail-closed) because the
 * re-computed subject no longer matches. Files that cannot be read contribute
 * nothing at both approval and check time, keeping the binding consistent.
 * Relative references resolve against `cwd` — the directory the hook will
 * execute in — because that is where the shell will find the script; resolving
 * them anywhere else (e.g. the process directory of a daemon serving many
 * workspaces) binds content the execution never reads, silently unbinding the
 * very drift protection this exists for. */
export function bindScriptContent(subject: string, cwd?: string): string {
  if (subject.startsWith("http POST ")) return subject;
  const refs = scriptReferences(subject);
  if (refs.length === 0) return subject;
  const parts = [subject];
  for (const ref of refs) {
    try {
      const path = cwd && !isAbsolute(ref) ? resolve(cwd, ref) : ref;
      const content = readFileSync(path);
      parts.push(
        `script:${ref}:sha256:${createHash("sha256").update(content).digest("hex")}`,
      );
    } catch {
 /* unreadable: unbound at both ends, consistently */
    }
  }
  return parts.join("\n");
}

/**
 * Manages approved command hashes, persisted to a JSON file. Loaded lazily;
 * `isTrusted` returns true for non-command hooks and when no trust file is
 * configured (trust is opt-in).
 */
export class HookTrustStore {
  private hashes: Set<string> | null = null;

  /** @param trustFile approval-store path; @param inert explicit opt-out for
   * embedders/tests that deliberately run ungated — distinct from forgetting
   * to wire the file, which fails closed. @param cwd the directory hooks
   * execute in — relative script references in approved commands bind their
   * content there, matching where the shell will read them. */
  constructor(
    private readonly trustFile: string | null = null,
    private readonly inert = false,
    private readonly cwd?: string,
  ) {}

 /** Load approved hook hashes from the trust file. */
  async load(): Promise<void> {
    if (!this.trustFile) {
      this.hashes = new Set();
      return;
    }
    try {
      const { readFile } = await import("node:fs/promises");
      const text = await readFile(this.trustFile, "utf-8");
      const data = JSON.parse(text) as { approved?: string[] };
      this.hashes = new Set(data.approved ?? []);
    } catch {
      this.hashes = new Set();
    }
  }

 /** Check if a side-effecting hook (command or http) is trusted (its subject
 * hash is approved). Returns true when trust is not configured
 * (backwards-compatible default) or for handler types that don't require
 * trust (mcp_tool/prompt/agent). */
  isTrusted(hook: HookEntry): boolean {
    const subject = trustSubject(hook);
    if (subject === null) return true; // handler type requires no trust
    if (this.inert) return true; // explicit opt-out — see constructor
    // A runner that was never given its trust file is a wiring gap, and a
    // wiring gap must not execute side-effecting hooks — same reasoning as
    // the not-yet-loaded case below.
    if (!this.trustFile) return false;
    // File configured but load() never ran: fail closed. Null conflating
    // "inert" with "not yet loaded" is how a wiring gap (or a fire-before-load
    // race) silently ran unapproved hooks.
    if (!this.hashes) return false;
    return this.hashes.has(hashCommand(bindScriptContent(subject, this.cwd)));
  }

 /** Approve a command hook's hash and persist to the trust file. */
  async approve(command: string): Promise<void> {
    if (!this.trustFile) return;
    if (!this.hashes) this.hashes = new Set();
    this.hashes.add(hashCommand(bindScriptContent(command, this.cwd)));
    try {
      const { writeFile, mkdir } = await import("node:fs/promises");
      const { dirname } = await import("node:path");
      await mkdir(dirname(this.trustFile), { recursive: true });
      await writeFile(
        this.trustFile,
        JSON.stringify({ approved: [...this.hashes] }, null, 2),
        "utf-8",
      );
    } catch {
 /* best-effort persistence */
    }
  }

 /** Get the set of approved command hashes (for UI display). */
  getApproved(): Set<string> {
    return this.hashes ?? new Set();
  }
}

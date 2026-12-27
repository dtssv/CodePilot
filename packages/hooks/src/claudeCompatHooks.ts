// .claude/settings.json hooks adapter: reads the hooks section of the
// .claude/settings.json-format config (project + user level) and maps it onto
// CP hook entries. Only the semantically equivalent subset maps — anything
// specific to that format (if conditions, shell selection, once/async,
// $ARGUMENTS prompt protocol, unknown events or handler types) is explicitly
// refused with a warning, never silently half-applied. Project-level settings
// load only for trusted projects; the caller owns that gate.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

/** Source events with an exact CP counterpart — everything else is refused. */
const EVENT_MAP: Record<string, string> = {
  PreToolUse: "PreToolUse",
  PostToolUse: "PostToolUse",
  PostToolUseFailure: "PostToolUseFailure",
  Notification: "Notification",
  UserPromptSubmit: "UserPromptSubmit",
  SessionStart: "SessionStart",
  SessionEnd: "SessionEnd",
  Stop: "Stop",
  SubagentStart: "SubagentStart",
  SubagentStop: "SubagentStop",
  PreCompact: "PreCompact",
  PostCompact: "PostCompact",
  PermissionRequest: "PermissionRequest",
  PermissionDenied: "PermissionDenied",
  Setup: "Setup",
  WorktreeCreate: "WorktreeCreate",
  CwdChanged: "CwdChanged",
  FileChanged: "FileChanged",
};

/** Source tool names with an exact CP counterpart, for matcher rewriting. Names
 * not in this table (MultiEdit, TodoWrite, WebSearch…) stay as written — they
 * simply never match, a safe degradation rather than a wrong widening. */
const TOOL_NAME_MAP: Record<string, string> = {
  Bash: "bash",
  Read: "read_file",
  Write: "write_file",
  Edit: "edit_file",
  Glob: "glob",
  Grep: "grep",
  LS: "ls",
  WebFetch: "web_fetch",
  NotebookEdit: "notebook_edit",
  Task: "task",
};

interface CompatHooksResult {
  /** Mapped entries ready to append onto a CP hooks config, per event. */
  hooks: Record<string, Array<Record<string, unknown>>>;
  /** Human-readable warnings for every refusal or rewrite. */
  warnings: string[];
  /** Count of entries that mapped cleanly. */
  mapped: number;
}

/** Rewrite source tool names inside a matcher regex. Word-boundary replacement:
 * the source names are capitalized words that never collide with regex syntax in
 * practice; exotic constructions like `[Bash]` are not a real-world pattern. */
function rewriteMatcher(matcher: string): string {
  let out = matcher;
  for (const [cc, cp] of Object.entries(TOOL_NAME_MAP)) {
    out = out.replace(new RegExp(`\\b${cc}\\b`, "g"), cp);
  }
  return out;
}

interface CcHookCommand {
  type?: string | undefined;
  command?: string | undefined;
  url?: string | undefined;
  headers?: Record<string, string> | undefined;
  timeout?: number | undefined;
  prompt?: string | undefined;
  [k: string]: unknown;
}

interface CcHookMatcher {
  matcher?: string | undefined;
  hooks?: CcHookCommand[] | undefined;
}

const UNSUPPORTED_KEYS: Record<string, string> = {
  if: "if conditions",
  shell: "shell selection",
  statusMessage: "statusMessage",
  once: "once",
  async: "async",
  asyncRewake: "asyncRewake",
  model: "per-hook model selection",
  allowedEnvVars: "allowedEnvVars header interpolation",
};

function mapOneEvent(ccEvent: string, matchers: CcHookMatcher[], out: CompatHooksResult, source: string): void {
  const cpEvent = EVENT_MAP[ccEvent];
  if (!cpEvent) {
    out.warnings.push(`${source}: hooks.${ccEvent} has no CP counterpart — skipped (not silently half-mapped)`);
    return;
  }
  for (const m of matchers) {
    const matcher = typeof m?.matcher === "string" ? rewriteMatcher(m.matcher) : "*";
    const list = Array.isArray(m?.hooks) ? m.hooks : [];
    for (const h of list) {
      const unsupported = Object.keys(UNSUPPORTED_KEYS).filter((k) => h?.[k] !== undefined);
      if (unsupported.length > 0) {
        out.warnings.push(`${source}: hooks.${ccEvent} entry uses ${unsupported.map((k) => UNSUPPORTED_KEYS[k]).join(", ")} — skipped; CP has no equivalent`);
        continue;
      }
      const entry: Record<string, unknown> = { matcher };
      let typed = false;
      if (h?.type === "command" && typeof h.command === "string") {
        entry.command = h.command;
        typed = true;
      } else if (h?.type === "http" && typeof h.url === "string") {
        entry.http = h.url;
        if (h.headers && typeof h.headers === "object") entry.httpHeaders = h.headers;
        typed = true;
      } else if (h?.type === "prompt" && typeof h.prompt === "string") {
        // The source prompt hooks use a $ARGUMENTS placeholder protocol CP does not
        // speak — refusing is the honest mapping.
        out.warnings.push(`${source}: hooks.${ccEvent} prompt hook uses the $ARGUMENTS protocol — skipped; rewrite as a CP prompt hook`);
        continue;
      } else if (h?.type === "agent") {
        out.warnings.push(`${source}: hooks.${ccEvent} agent hooks are not yet mapped — skipped`);
        continue;
      }
      if (!typed) {
        out.warnings.push(`${source}: hooks.${ccEvent} entry has unknown or missing handler type — skipped`);
        continue;
      }
      if (typeof h.timeout === "number") entry.timeout = Math.round(h.timeout * 1000); // seconds → milliseconds
      (out.hooks[cpEvent] ??= []).push(entry);
      out.mapped++;
    }
  }
}

/** Parse one settings.json-shaped object. Pure — exported for testing. */
export function mapClaudeSettingsHooks(settings: unknown, source: string): CompatHooksResult {
  const out: CompatHooksResult = { hooks: {}, warnings: [], mapped: 0 };
  const hooks = (settings as { hooks?: unknown | undefined } | null)?.hooks;
  if (!hooks || typeof hooks !== "object") return out;
  for (const [event, matchers] of Object.entries(hooks as Record<string, unknown>)) {
    if (!Array.isArray(matchers)) {
      out.warnings.push(`${source}: hooks.${event} is not a matcher array — skipped`);
      continue;
    }
    mapOneEvent(event, matchers as CcHookMatcher[], out, source);
  }
  return out;
}

/** Load and map `.claude/settings.json` hooks from the project and user level.
 * `projectTrusted` gates the project file — a repo's hooks are executable
 * content and must never load from an untrusted tree. */
export function loadClaudeCompatHooks(cwd: string, opts: { projectTrusted: boolean; homeDir?: string | undefined }): CompatHooksResult {
  const merged: CompatHooksResult = { hooks: {}, warnings: [], mapped: 0 };
  const absorb = (r: CompatHooksResult) => {
    for (const [event, entries] of Object.entries(r.hooks)) {
      (merged.hooks[event] ??= []).push(...entries);
    }
    merged.warnings.push(...r.warnings);
    merged.mapped += r.mapped;
  };
  const userPath = join(opts.homeDir ?? homedir(), ".claude", "settings.json");
  if (existsSync(userPath)) {
    try {
      absorb(mapClaudeSettingsHooks(JSON.parse(readFileSync(userPath, "utf-8")), userPath));
    } catch {
      merged.warnings.push(`${userPath}: unreadable or invalid JSON — skipped`);
    }
  }
  const projectPath = join(cwd, ".claude", "settings.json");
  if (opts.projectTrusted && existsSync(projectPath)) {
    try {
      absorb(mapClaudeSettingsHooks(JSON.parse(readFileSync(projectPath, "utf-8")), projectPath));
    } catch {
      merged.warnings.push(`${projectPath}: unreadable or invalid JSON — skipped`);
    }
  }
  return merged;
}

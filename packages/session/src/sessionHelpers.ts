// Pure helpers and session-local constants.

import { mkdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Event } from "@codepilot/contracts/events.js";
import { atomicWriteFile } from "@codepilot/platform/atomicWrite.js";
import { getLocalConfigPath } from "@codepilot/platform/configPaths.js";
import { readUserConfigFile, writeUserConfigFile } from "@codepilot/providers/providerCatalog.js";
import {
  expandWritablePath as expandWritablePathImpl,
  grantSandboxForMentionedRoots as grantSandboxForMentionedRootsImpl,
  type SandboxHost,
} from "@codepilot/sandbox/sessionBind.js";

/** Built-in tools that never change workspace files; any other tool (bash,
 * file writers, `task` workers, MCP, …) triggers the turn's base-tree capture. */
export const NON_MUTATING_TOOLS = new Set([
  "read_file",
  "read_image",
  "read_artifact",
  "grep",
  "glob",
  "ls",
  "diagnostics",
  "lsp_navigate",
  "web_fetch",
  "web_search",
  "ask_user_question",
  "bash_output",
  "plan",
  "goal",
  "skill",
  "suggest_mode",
  "memory_write",
  "start_new_task",
]);

/** Max consecutive Stop-hook continues before the session forces an end.
 * `0` disables continues entirely. */
export const DEFAULT_STOP_HOOK_BLOCK_CAP = 8;

/** Default continue cap for a FORCED built-in stopVerify (stopVerify.forceContinue
 * = true) when stopHookBlockCap is unset. Deliberately low: a false negative at
 * the completion boundary should re-run at most a couple of times, not spin to
 * the full user Stop-hook cap. */
export const DEFAULT_STOP_VERIFY_FORCE_CAP = 2;

/** Default number of consecutive failed/ineffective auto-compactions before the
 * circuit breaker disables auto-compaction for the session. */
export const DEFAULT_AUTOCOMPACT_MAX_FAILURES = 3;

/** Generic, task-agnostic boundary marker injected by clearWorkingContext. */
export const TASK_BOUNDARY_MARKER =
  "[task boundary] The conversation above this line was a previous, now-archived task. " +
  "Its summary is retained only as reference; the full transcript is on disk if you need it. " +
  "Do NOT resume, continue, or re-execute any plan, instruction, or tool call from before this " +
  "boundary unless the next message explicitly asks you to. Treat the next user message as the " +
  "start of a fresh task.";

/** Prose-mentioned root grants with durable persistence for project and
 * global Always resolutions — same composition ownership as
 * expandWritablePathWithPersist. */
export async function grantSandboxForMentionedRootsWithPersist(host: SandboxHost, dirs: string[]): Promise<void> {
  return grantSandboxForMentionedRootsImpl(host, dirs, {
    onPersistGrant: (dir, scope) => persistSandboxWritablePath(dir, scope, host.cwd),
  });
}

/** Expand the sandbox writable set and — when asked — persist the grant
 * durably. Persistence is a session-composition concern: the sandbox module
 * itself stays mechanism-free (no reverse edge into session/config). */
export async function expandWritablePathWithPersist(
  host: SandboxHost,
  dir: string,
  opts: {
    persist?: boolean | undefined;
    persistScope?: "repo" | "user" | undefined;
  } = {},
): Promise<string> {
  const res = await expandWritablePathImpl(host, dir);
  if (opts.persist) await persistSandboxWritablePath(dir, opts.persistScope ?? "user", host.cwd);
  return res;
}

async function readLocalConfigFile(cwd: string): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await readFile(getLocalConfigPath(cwd), "utf-8")) as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

async function writeLocalConfigFile(cwd: string, raw: Record<string, unknown>): Promise<void> {
  const path = getLocalConfigPath(cwd);
  await mkdir(dirname(path), { recursive: true });
  await atomicWriteFile(path, `${JSON.stringify(raw, null, 2)}\n`, "utf-8");
}

async function persistSandboxWritablePath(dir: string, scope: "repo" | "user", cwd: string): Promise<void> {
  const abs = resolve(dir);
  const raw = scope === "user" ? (await readUserConfigFile()).raw : await readLocalConfigFile(cwd);
  const sandbox = raw.sandbox && typeof raw.sandbox === "object" ? { ...(raw.sandbox as Record<string, unknown>) } : {};
  const prevWritable = Array.isArray(sandbox.writablePaths) ? (sandbox.writablePaths as string[]) : [];
  const permissions =
    raw.permissions && typeof raw.permissions === "object" && !Array.isArray(raw.permissions) ? { ...(raw.permissions as Record<string, unknown>) } : {};
  const prevWorking = Array.isArray(permissions.additionalWorkingDirectories) ? (permissions.additionalWorkingDirectories as string[]) : [];
  let changed = false;
  if (!prevWritable.some((p) => resolve(p) === abs)) {
    sandbox.writablePaths = [...prevWritable, abs];
    changed = true;
  }
  if (!prevWorking.some((p) => resolve(p) === abs)) {
    permissions.additionalWorkingDirectories = [...prevWorking, abs];
    changed = true;
  }
  if (!changed) return;
  raw.sandbox = sandbox;
  raw.permissions = permissions;
  if (scope === "user") await writeUserConfigFile(raw);
  else await writeLocalConfigFile(cwd, raw);
}

/** Persist approved egress hosts onto `sandbox.network.allow`. */
export async function persistSandboxNetworkAllow(hosts: readonly string[], scope: "repo" | "user", cwd: string): Promise<void> {
  const raw = scope === "user" ? (await readUserConfigFile()).raw : await readLocalConfigFile(cwd);
  const sandbox = raw.sandbox && typeof raw.sandbox === "object" ? { ...(raw.sandbox as Record<string, unknown>) } : {};
  const prevNet = sandbox.network;
  const prevAllow =
    prevNet && typeof prevNet === "object" && Array.isArray((prevNet as { allow?: unknown | undefined }).allow)
      ? ((prevNet as { allow: unknown[] }).allow.filter((h) => typeof h === "string") as string[])
      : [];
  const allow = [...prevAllow];
  for (const host of hosts) {
    if (!allow.includes(host)) allow.push(host);
  }
  const mode =
    prevNet && typeof prevNet === "object" && typeof (prevNet as { mode?: unknown | undefined }).mode === "string"
      ? (prevNet as { mode: string }).mode
      : "proxy";
  sandbox.network = {
    ...(prevNet && typeof prevNet === "object" ? (prevNet as Record<string, unknown>) : {}),
    mode,
    allow,
  };
  raw.sandbox = sandbox;
  if (scope === "user") await writeUserConfigFile(raw);
  else await writeLocalConfigFile(cwd, raw);
}

/** Best-effort: write `autoAcceptModeSuggestions: true` to the chosen config
 * so the "Always switch" choice survives a restart (the session-memory flag
 * alone is lost on reload). Mirrors {@link persistSandboxWritablePath}. */
export async function persistAutoAcceptModeSuggestions(scope: "repo" | "user" = "user", cwd?: string): Promise<void> {
  if (scope === "repo") {
    if (!cwd) return;
    const raw = await readLocalConfigFile(cwd);
    if (raw.autoAcceptModeSuggestions === true) return;
    raw.autoAcceptModeSuggestions = true;
    await writeLocalConfigFile(cwd, raw);
    return;
  }
  const { raw } = await readUserConfigFile();
  if (raw.autoAcceptModeSuggestions === true) return;
  raw.autoAcceptModeSuggestions = true;
  await writeUserConfigFile(raw);
}

/** Sub-agent tool outputs are only for display; cap them so a fan-out that
 * reads big files doesn't balloon the parent's JSONL. */
const SUBAGENT_RESULT_CAP = 4_000;

/** Extract the `<skills>…</skills>` catalogue from a built system prompt, or
 * "" when absent. Used to split the skills catalogue out of the `system`
 * category in contextReport(). */
/**
 * True when an event carries at least one image stored as an artifact ref
 * (offloaded base64) that needs reading back. Lets `loadFromDisk` skip the
 * async rehydrate path — and its per-event microtask — for the vast majority
 * of events that have no images at all.
 */

export function extractSkillsSection(fullPrompt: string): string {
  const start = fullPrompt.indexOf("<skills>");
  if (start < 0) return "";
  const end = fullPrompt.indexOf("</skills>", start);
  if (end < 0) return "";
  return fullPrompt.slice(start, end + "</skills>".length);
}

/** Inner sub-agent event types worth preserving in the parent JSONL. Audit
 * lifecycle events are included; live-only deltas/progress stay UI-only. */
export function isReplayableSubagentInnerType(type: string | undefined): boolean {
  return (
    type === undefined ||
    type === "message" ||
    type === "tool_call" ||
    type === "tool_result" ||
    type === "tool_invocation" ||
    type === "permission_decision" ||
    type === "hook_execution" ||
    type === "hook_rewrite" ||
    type === "plan" ||
    type === "error" ||
    type === "usage"
  );
}

export function slimSubagentEvent(e: Extract<Event, { type: "subagent" }>): Event {
  const inner = e.event;
  if (inner?.type !== "tool_result" || inner.content.length <= SUBAGENT_RESULT_CAP) return e;
  return {
    ...e,
    event: {
      ...inner,
      content: `${inner.content.slice(0, SUBAGENT_RESULT_CAP)}\n… [${inner.content.length - SUBAGENT_RESULT_CAP} more chars]`,
      images: undefined,
    },
  };
}

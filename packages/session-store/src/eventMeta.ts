// Helpers for stamping persisted session events with harness-style metadata
// (cwd, git branch, core version, parent chain).

import { SESSION_FORMAT_VERSION } from "@codepilot/contracts/session.js";
import type { Event } from "@codepilot/contracts/events.js";
import { readGitBranchFromDir } from "@codepilot/platform/gitBranch.js";

const SESSION_SCHEMA_VERSION = SESSION_FORMAT_VERSION;

/** Best-effort current branch; never throws. */
export function readGitBranch(cwd: string): string | undefined {
  return readGitBranchFromDir(cwd);
}

/**
 * Stable link id used for `parentId` chaining. Prefer real entity ids
 * (`message` / `tool_call`); synthesize for otherwise anonymous rows.
 */
export function linkIdForEvent(e: Event): string | undefined {
  switch (e.type) {
    case "message":
    case "tool_call":
      return e.id;
    case "tool_result":
      return `result:${e.toolCallId}`;
    case "tool_started":
      return `started:${e.toolCallId}`;
    case "permission_decision":
      return `permission:${e.toolCallId}`;
    case "request":
      return `request:${e.startedAt}`;
    case "compaction":
      return e.keepFrom !== undefined ? `compaction:${e.keepFrom}` : `compaction:${e.ts ?? 0}`;
    case "compaction_diagnostic":
      return `compaction-diagnostic:${e.ts ?? 0}`;
    case "native_compaction":
      return `native-compaction:${e.ts ?? 0}`;
    case "error":
      return `error:${e.ts ?? 0}:${e.message.slice(0, 24)}`;
    case "mode":
      return `mode:${e.mode}:${e.ts ?? 0}`;
    case "model":
      return `model:${e.model}:${e.ts ?? 0}`;
    case "subagent":
      return `subagent:${e.parentToolCallId}:${e.index}`;
    default:
      return undefined;
  }
}

interface StampContext {
  cwd: string;
  gitBranch?: string | undefined;
  parentId?: string | undefined;
  nodeId?: string | undefined;
  treeParent?: string | null | undefined;
  now?: number | undefined;
  version?: string | undefined;
  schemaVersion?: number | undefined;
}

/** Attach EventMeta fields without mutating the live in-memory event. Every
 * append is a new line in the append-only log, so its node identity, causal
 * parent and tree parent must come from the current append context. Reusing
 * an event object that was read from disk (for example a retained compaction
 * boundary) must not copy its old node metadata: duplicate node ids fork or
 * break the branch path on the next load. Navigation markers (`branch` and
 * `rewind`) intentionally choose their destination through `treeParent`. */
export function stampEventMeta(e: Event, ctx: StampContext): Event {
  const navigation = e.type === "branch" || e.type === "rewind";
  const meta = {
    ts: e.ts ?? ctx.now ?? Date.now(),
    parentId: ctx.parentId,
    nodeId: ctx.nodeId ?? e.nodeId,
    treeParent: navigation && e.treeParent !== undefined ? e.treeParent : ctx.treeParent,
    cwd: e.cwd ?? ctx.cwd,
    gitBranch: e.gitBranch ?? ctx.gitBranch,
    version: e.version ?? ctx.version,
    schemaVersion: e.schemaVersion ?? ctx.schemaVersion ?? SESSION_SCHEMA_VERSION,
  };
  return { ...e, ...meta };
}

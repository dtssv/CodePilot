// Helpers for stamping persisted session events with harness-style metadata
// (cwd, git branch, core version, parent chain).

import { spawnSync } from "node:child_process";
import { SESSION_FORMAT_VERSION } from "@codepilot/contracts/session.js";
import type { Event } from "@codepilot/contracts/events.js";

const SESSION_SCHEMA_VERSION = SESSION_FORMAT_VERSION;

/** Best-effort current branch; never throws. */
export function readGitBranch(cwd: string): string | undefined {
  try {
    const r = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: 1500,
      windowsHide: true,
    });
    if (r.status !== 0) return undefined;
    const branch = (r.stdout ?? "").trim();
    return branch || undefined;
  } catch {
    return undefined;
  }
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

/** Attach EventMeta fields without mutating the live in-memory event. */
export function stampEventMeta(e: Event, ctx: StampContext): Event {
  const meta = {
    ts: e.ts ?? ctx.now ?? Date.now(),
    parentId: e.parentId ?? ctx.parentId,
    nodeId: e.nodeId ?? ctx.nodeId,
    treeParent: e.treeParent !== undefined ? e.treeParent : ctx.treeParent,
    cwd: e.cwd ?? ctx.cwd,
    gitBranch: e.gitBranch ?? ctx.gitBranch,
    version: e.version ?? ctx.version,
    schemaVersion: e.schemaVersion ?? ctx.schemaVersion ?? SESSION_SCHEMA_VERSION,
  };
  return { ...e, ...meta };
}

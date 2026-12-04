// Session fork and list/search summaries. Extracted from Session (move-only split).

import { copyFile, mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { codeModeStorePath } from "../tools/codeModeStore.js";
import type {
  CodepilotConfig,
  Event,
  ForkOrigin,
  PermissionRequest,
  PermissionResolution,
  SessionOptions,
  SessionSummary,
} from "../types.js";
import {
  countMessages,
  generateSessionId,
  loadTitleFromDisk,
  type RichSessionSummary,
  sessionPath,
} from "./session-utils.js";

export type ForkHost = {
  id: string;
  cwd: string;
  config: CodepilotConfig;
  model: string;
  systemPromptExtra: SessionOptions["systemPromptExtra"];
  mode: SessionOptions["agentMode"];
  onPermissionRequest?: (
    req: PermissionRequest,
  ) => Promise<PermissionResolution>;
  persisted: Event[];
  events: Event[];
  title: string | null;
  seedForkChild(child: import("./session.js").Session): Promise<void>;
};

/** Returns a short summary of this session for list/search use. */
export async function getSessionSummary(host: ForkHost): Promise<SessionSummary> {
  const path = sessionPath(host.id);
  let updatedAt = Date.now();
  try {
    const st = await stat(path);
    updatedAt = st.mtimeMs;
  } catch {
    /* default */
  }
  const title = host.title ?? (await loadTitleFromDisk(host.id));
  return {
    id: host.id,
    title: title ?? "(untitled)",
    updatedAt,
    cwd: host.cwd,
  };
}

/** Returns an enriched summary including mode/model/messageCount. The
 * base SessionSummary is kept tight for back-compat; callers that want
 * the rich fields use this method. */
export async function getRichSessionSummary(
  host: ForkHost,
): Promise<RichSessionSummary> {
  const base = await getSessionSummary(host);
  return {
    ...base,
    mode: host.mode,
    model: host.model,
    messageCount: countMessages(host.events),
  };
}

/**
 * Create a new session that **references** this session's history instead of
 * copying it: the child file stores only its own new events, and its format
 * header records `{sessionId, atEventIndex, fullHistory}`. At load time the
 * parent prefix is merged in memory (fork metadata + shared
 * transcript). This keeps forks cheap and
 * lets several children branch from the same parent without duplicating lines.
 *
 * The default source is the parent's model-facing live transcript; pass
 * `{ fullHistory: true }` to inherit the complete append-only log instead.
 * `atEventIndex` is an exclusive cutoff in that source.
 */
export async function forkSession(
  host: ForkHost,
  atEventIndex?: number,
  opts?: { fullHistory?: boolean },
): Promise<import("./session.js").Session> {
  const newId = generateSessionId();
  const { Session } = await import("./session.js");
  const forkedFrom: ForkOrigin = {
    sessionId: host.id,
    ...(atEventIndex !== undefined ? { atEventIndex } : {}),
    ...(opts?.fullHistory ? { fullHistory: true } : {}),
  };
  const forked = new Session(newId, {
    cwd: host.cwd,
    config: host.config,
    model: host.model,
    systemPromptExtra: host.systemPromptExtra,
    agentMode: host.mode,
    onPermissionRequest: host.onPermissionRequest,
    forkedFrom,
  });
  await forked.init();
  // A fork with no events yet must still persist its parent reference; the
  // reload then merges the inherited prefix into the new child's view.
  await forked.ensureFormatHeader();
  await forked.reloadFromDisk();
  await host.seedForkChild(forked);
  // The codemode store is per-session state, not transcript: the child starts
  // from the parent's values as they stand at fork time. A point-fork below
  // the tail therefore carries writes younger than the cutoff — the store has
  // no per-write event ordering to replay, and the divergence window is the
  // few executions since that message. Fail-soft: a missing or unreadable
  // parent store must never fail the fork.
  try {
    const childStore = codeModeStorePath(host.cwd, newId);
    await mkdir(dirname(childStore), { recursive: true });
    await copyFile(codeModeStorePath(host.cwd, host.id), childStore);
  } catch {
    /* no parent store to inherit — the child starts empty */
  }
  return forked;
}
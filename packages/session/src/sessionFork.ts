// Session fork and list/search summaries.

import { readFile } from "node:fs/promises";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { codeModeStorePath, projectStoreAtCutoff, readCausalStore } from "@codepilot/tools/codeModeStore.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { PermissionRequest, PermissionResolution } from "@codepilot/contracts/permissions.js";
import type { ForkOrigin, SessionOptions, SessionSummary } from "@codepilot/contracts/session.js";
import { countMessages, generateSessionId, loadTitleFromDisk, type RichSessionSummary, sessionPath } from "./sessionUtils.js";
import { parentForkCut } from "@codepilot/session-store/format.js";
import { readColdSessionText } from "@codepilot/session-store/compression.js";

type ForkHost = {
  id: string;
  cwd: string;
  config: CodepilotConfig;
  fileConfig: CodepilotConfig;
  permissionRuleScopes?: SessionOptions["permissionRuleScopes"] | undefined;
  model: string;
  systemPromptExtra: SessionOptions["systemPromptExtra"];
  mode: SessionOptions["agentMode"];
  onPermissionRequest?: ((req: PermissionRequest) => Promise<PermissionResolution>) | undefined;
  persisted: readonly Event[];
  events: readonly Event[];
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
export async function getRichSessionSummary(host: ForkHost): Promise<RichSessionSummary> {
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
  opts?: { fullHistory?: boolean | undefined },
): Promise<import("./session.js").Session> {
  const newId = generateSessionId();
  const { Session } = await import("./session.js");
  // Frozen by construction: an omitted cutoff freezes at the parent's current
  // length. Without the recorded index the load-time merge falls back to the
  // parent's LIVE length (read.ts), so every reload would silently re-absorb
  // whatever the parent did after the fork — the child's inherited prefix
  // would drift under its feet and two loads of the same child could disagree.
  // A fork is a point-in-time copy semantics-wise; nothing consumes
  // live-tracking. Explicit point-fork cutoffs are unaffected.
  // The cutoff indexes the same space the loader slices: the projected live
  // view for default forks, the full branch log for fullHistory forks (the
  // live view of a compacted parent is SHORTER than its raw log — freezing a
  // full-history fork at the live length would truncate the inheritance).
  const frozenIndex = atEventIndex ?? (opts?.fullHistory ? host.persisted.length : host.events.length);
  const view = opts?.fullHistory ? host.persisted : host.events;
  const lastIncluded = frozenIndex > 0 ? view[frozenIndex - 1] : undefined;
  const lastId = lastIncluded && typeof (lastIncluded as { id?: unknown | undefined }).id === "string" ? (lastIncluded as { id: string }).id : undefined;
  const parentText = (await readFile(sessionPath(host.id), "utf-8").catch(() => null)) ?? (await readColdSessionText(host.id)) ?? "";
  const cut = parentForkCut(parentText, frozenIndex >= view.length ? undefined : lastId);
  const forkedFrom: ForkOrigin = {
    sessionId: host.id,
    atEventIndex: frozenIndex,
    atByteOffset: cut.atByteOffset,
    atEventSeq: cut.atEventSeq,
    ...(opts?.fullHistory ? { fullHistory: true } : {}),
  };
  const forked = new Session(newId, {
    cwd: host.cwd,
    config: host.config,
    fileConfig: host.fileConfig,
    permissionRuleScopes: host.permissionRuleScopes,
    model: host.model,
    systemPromptExtra: host.systemPromptExtra,
    agentMode: host.mode,
    onPermissionRequest: host.onPermissionRequest,
    forkedFrom,
  });
  await forked.lifecycle.init();
  // A fork with no events yet must still persist its parent reference; the
  // reload then merges the inherited prefix into the new child's view.
  await forked.ensureFormatHeader();
  await forked.lifecycle.reloadFromDisk();
  await host.seedForkChild(forked);
  // The codemode store is per-session state, not transcript: the child starts
  // from the parent's values as they stand at fork time. A point-fork below
  // the tail therefore carries writes younger than the cutoff — the store has
  // no per-write event ordering to replay, and the divergence window is the
  // few executions since that message. Fail-soft: a missing or unreadable
  // parent store must never fail the fork.
  try {
    const causal = await readCausalStore(host.cwd, host.id);
    // Count the code_mode executions the child inherits: causally younger
    // writes must not leak across the cutoff. Tool events carry the tool
    // name in `tool`/`toolName`/`name` depending on envelope version — match
    // structurally; code_mode is distinctive enough that nothing else can
    // over-count. Executions without surviving events (compacted away) are a
    // bounded under-count — the divergence documented below shrinks, never
    // grows.
    const cutoffIndex = forkedFrom.atEventIndex ?? host.events.length;
    const isPointFork = cutoffIndex < host.events.length;
    // Tail forks inherit the store as it stands — no divergence exists.
    // Point forks project at the count of inherited executions; counting is a
    // lower bound when compaction removed execution events, so projection can
    // only ever under-restore within the bounded chain — never invent state.
    let projected: Record<string, unknown>;
    if (isPointFork) {
      let executions = 0;
      for (const e of host.events.slice(0, cutoffIndex)) {
        const rec = e as unknown as Record<string, unknown>;
        if (rec.tool === "code_mode" || rec.toolName === "code_mode" || rec.name === "code_mode") {
          executions += 1;
        }
      }
      projected = projectStoreAtCutoff(causal, executions);
    } else {
      projected = {};
      for (const [k, entry] of Object.entries(causal.entries)) {
        if (!entry.del) projected[k] = entry.v;
      }
    }
    const childStore = codeModeStorePath(host.cwd, newId);
    await mkdir(dirname(childStore), { recursive: true });
    const entries: Record<string, { v: unknown; w: number }> = {};
    for (const [k, v] of Object.entries(projected)) entries[k] = { v, w: 0 };
    await writeFile(childStore, JSON.stringify({ seq: 0, entries }), "utf-8");
  } catch {
    /* no parent store to inherit — the child starts empty */
  }
  return forked;
}

export type ForkSeedHost = {
  deliveryRoots: readonly string[];
  setDeliveryRoots(value: readonly string[]): void;
  title: string | null;
  rebuildSystemPrompt(opts?: { scope?: "full" | "volatile" | undefined }): Promise<void>;
  meta: { setTitle(title: string): Promise<void> };
};

/** Seed a fresh fork child with the parent's delivery roots, rebuilt prompt,
 * and title so the child opens as a faithful continuation context. */
export async function seedForkChildImpl(host: ForkSeedHost, child: ForkSeedHost): Promise<void> {
  child.setDeliveryRoots([...host.deliveryRoots]);
  await child.rebuildSystemPrompt();
  if (host.title) {
    await child.meta.setTitle(host.title);
  }
}

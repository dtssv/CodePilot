// Durable per-sub-agent transcript store: an append-only JSONL file at
// `<projectStateDir>/subagents/<sessionId>.jsonl` of replayable events only.
// It makes a sub-agent CONTINUABLE — passing its sessionId back replays stored
// events as history instead of restarting. Best-effort: a missing/corrupt file
// just means the sub-agent runs fresh.

import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Event } from "@codepilot/contracts/events.js";

/** Event kinds worth persisting for replay and recovery. `tool_started` and
 * canonical `tool_invocation` rows are control evidence rather than model text:
 * the provider projection ignores them, but crash/resume logic uses them to
 * distinguish never-started from outcome-unknown. Deltas / activity / retry are
 * live-only. */
function isReplayable(e: Event): boolean {
  return (
    e.type === "message" ||
    e.type === "tool_call" ||
    e.type === "tool_started" ||
    e.type === "tool_result" ||
    e.type === "tool_invocation" ||
    e.type === "hook_execution" ||
    e.type === "hook_rewrite" ||
    e.type === "plan" ||
    e.type === "usage" ||
    e.type === "error"
  );
}

/** Sanitize a sub-agent id into a safe filename stem. */
function safeStem(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120) || "subagent";
}

export class SubagentStore {
  private readonly dir: string;
  // Serialize appends per transcript. Sub-agent event emission is normally
  // sequential, but usage/hook side paths may race; unordered appends would
  // make recovery evidence depend on filesystem scheduling.
  private readonly queues = new Map<string, Promise<void>>();

  constructor(projectStateDir: string) {
    this.dir = join(projectStateDir, "subagents");
  }

  private async enqueue<T>(sessionId: string, write: () => Promise<T>): Promise<T> {
    const prior = this.queues.get(sessionId) ?? Promise.resolve();
    const next = prior.then(write);
    this.queues.set(
      sessionId,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return await next;
  }

  private async writeLines(sessionId: string, lines: string[], mode: "a" | "w"): Promise<void> {
    const file = this.pathFor(sessionId);
    await mkdir(dirname(file), { recursive: true });
    const fh = await open(file, mode, 0o600);
    try {
      const body = lines.length === 0 ? "" : `${lines.join("\n")}\n`;
      if (mode === "a") await fh.appendFile(body, "utf-8");
      else await fh.writeFile(body, "utf-8");
      await fh.sync();
    } finally {
      await fh.close();
    }
  }

  private pathFor(sessionId: string): string {
    return join(this.dir, `${safeStem(sessionId)}.jsonl`);
  }

  /** Append one replayable event and fsync it before resolving. Live-only
   * events are ignored; durable-write failures propagate so callers can close
   * the execution gate instead of continuing without recovery evidence. */
  async append(sessionId: string, event: Event): Promise<void> {
    if (!isReplayable(event)) return;
    await this.enqueue(sessionId, () => this.writeLines(sessionId, [JSON.stringify(event)], "a"));
  }

  /** Append many events in order as one serialized write. */
  async appendAll(sessionId: string, events: Event[]): Promise<void> {
    const lines = events.filter(isReplayable).map((e) => JSON.stringify(e));
    if (lines.length === 0) return;
    await this.enqueue(sessionId, () => this.writeLines(sessionId, lines, "a"));
  }

  /** Replace the file with exactly these events (used when an adopted attempt
   * supersedes earlier discarded attempts). */
  async replace(sessionId: string, events: Event[]): Promise<void> {
    const lines = events.filter(isReplayable).map((e) => JSON.stringify(e));
    await this.enqueue(sessionId, () => this.writeLines(sessionId, lines, "w"));
  }

  /** Load a sub-agent's stored events in order, or [] if none/unreadable. */
  async load(sessionId: string): Promise<Event[]> {
    try {
      const raw = await readFile(this.pathFor(sessionId), "utf-8");
      const out: Event[] = [];
      for (const line of raw.split("\n")) {
        const t = line.trim();
        if (t === "") continue;
        try {
          out.push(JSON.parse(t) as Event);
        } catch {
          /* skip a corrupt line, keep the rest */
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  /** Whether a sub-agent transcript exists and has at least one event. */
  async exists(sessionId: string): Promise<boolean> {
    const events = await this.load(sessionId);
    return events.length > 0;
  }

  /** Path to the small JSON sidecar holding non-event metadata (e.g. the
   * worktree a sub-agent ran in, so a continue can re-attach to it). */
  private metaPathFor(sessionId: string): string {
    return join(this.dir, `${safeStem(sessionId)}.meta.json`);
  }

  /** Persist this sub-agent's metadata (merged over any existing). Best-effort:
   * a failure just means a continue can't re-attach to the prior worktree. */
  async saveMeta(sessionId: string, meta: SubagentMeta): Promise<void> {
    const file = this.metaPathFor(sessionId);
    try {
      const prev = await this.loadMeta(sessionId);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ ...prev, ...meta }, null, 2), "utf-8");
    } catch {
      /* best-effort */
    }
  }

  /** Load this sub-agent's metadata, or {} when absent/unreadable. */
  async loadMeta(sessionId: string): Promise<SubagentMeta> {
    try {
      const raw = await readFile(this.metaPathFor(sessionId), "utf-8");
      const parsed = JSON.parse(raw) as SubagentMeta;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
}

/** Non-event metadata persisted alongside a sub-agent's transcript. */
interface SubagentMeta {
  /** The git worktree this sub-agent ran in, so a continue can re-attach to the
   * same checkout (or re-create from the same branch) instead of branching from
   * a fresh HEAD. */
  worktree?:
    | {
        path: string;
        branch: string;
        baseRef: string;
        baseSha?: string | undefined;
        repoRoot: string;
      }
    | undefined;
}

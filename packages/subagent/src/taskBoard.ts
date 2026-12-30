// Shared task board for coordinating parallel sub-agents: a single append-only
// JSONL log (the source of truth) folded into a task snapshot at read time.
// Mutations are compare-and-set: every write takes the board lock, re-folds the
// log, validates its precondition against CURRENT state, and only then appends —
// so two members racing for one task never both win, even across processes.
// Dependencies (blockedBy) gate claiming; write scopes warn on overlapping
// ownership. Best-effort/fail-soft — a failed append just means the entry was
// lost; corrupt lines are skipped on read.

import { appendFile, mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

export type TaskBoardEntry =
  | {
      kind: "create";
      id: string;
      title: string;
      detail?: string | undefined;
      blockedBy?: string[] | undefined;
      writeScopes?: string[] | undefined;
      at: number;
    }
  | { kind: "claim"; id: string; owner: string; at: number }
  | { kind: "release"; id: string; owner: string; at: number }
  | { kind: "update"; id: string; owner: string; note: string; at: number }
  | {
      kind: "complete";
      id: string;
      owner: string;
      result?: string | undefined;
      at: number;
    }
  | { kind: "reopen"; id: string; at: number }
  | { kind: "delete"; id: string; at: number };

type TaskStatus = "open" | "claimed" | "done";

export interface TaskSnapshot {
  id: string;
  title: string;
  detail?: string | undefined;
  status: TaskStatus;
  owner?: string | undefined;
  result?: string | undefined;
  notes: string[];
  /** Tasks that must be done before this one can be claimed. */
  blockedBy: string[];
  /** Path prefixes this task expects to write; overlapping claims warn. */
  writeScopes: string[];
  createdAt: number;
  updatedAt: number;
}

interface TaskBoardResult {
  ok: boolean;
  reason: string;
  task?: TaskSnapshot | undefined;
  /** Non-fatal coordination hints (e.g. write-scope overlap with a peer). */
  warnings?: string[] | undefined;
}

/** Two scopes overlap when either is a prefix of the other (normalised). */
function scopePairOverlap(a: string, b: string): boolean {
  const na = a.replace(/\/+$/, "");
  const nb = b.replace(/\/+$/, "");
  if (na === "" || nb === "") return false;
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

function scopesOverlap(a: readonly string[], b: readonly string[]): boolean {
  return a.some((x) => b.some((y) => scopePairOverlap(x, y)));
}

/** Fold the append-only entry log into current task state. Invariants are
 * re-checked per entry so a replayed/raced log stays consistent: only the
 * first valid claim wins, non-owner writes are dropped, unknown-task and
 * duplicate-create entries are ignored. Dependencies gate claiming here too —
 * a claim appended before its blockers completed is void on replay, matching
 * the write-path check. */
export function foldTasks(entries: TaskBoardEntry[]): Map<string, TaskSnapshot> {
  const tasks = new Map<string, TaskSnapshot>();
  const blockersDone = (blockedBy: readonly string[]): boolean => blockedBy.every((dep) => tasks.get(dep)?.status === "done");
  for (const e of entries) {
    switch (e.kind) {
      case "create": {
        if (tasks.has(e.id)) break;
        tasks.set(e.id, {
          id: e.id,
          title: e.title,
          detail: e.detail,
          status: "open",
          notes: [],
          blockedBy: e.blockedBy ?? [],
          writeScopes: e.writeScopes ?? [],
          createdAt: e.at,
          updatedAt: e.at,
        });
        break;
      }
      case "claim": {
        const t = tasks.get(e.id);
        if (!t || t.status !== "open" || !blockersDone(t.blockedBy)) break;
        t.status = "claimed";
        t.owner = e.owner;
        t.updatedAt = e.at;
        break;
      }
      case "release": {
        const t = tasks.get(e.id);
        if (!t || t.status !== "claimed" || t.owner !== e.owner) break;
        t.status = "open";
        delete t.owner;
        t.updatedAt = e.at;
        break;
      }
      case "update": {
        const t = tasks.get(e.id);
        if (!t || t.owner !== e.owner) break;
        t.notes.push(e.note);
        t.updatedAt = e.at;
        break;
      }
      case "complete": {
        const t = tasks.get(e.id);
        if (!t || t.status !== "claimed" || t.owner !== e.owner) break;
        t.status = "done";
        t.result = e.result;
        t.updatedAt = e.at;
        break;
      }
      case "reopen": {
        const t = tasks.get(e.id);
        if (!t || t.status !== "done") break;
        t.status = "open";
        delete t.owner;
        delete t.result;
        t.updatedAt = e.at;
        break;
      }
      case "delete": {
        tasks.delete(e.id);
        break;
      }
    }
  }
  return tasks;
}

const LOCK_TIMEOUT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

export class TaskBoard {
  private readonly file: string;
  private readonly lockDir: string;

  constructor(projectStateDir: string) {
    this.file = join(projectStateDir, "taskboard.jsonl");
    this.lockDir = `${this.file}.lock`;
  }

  async list(): Promise<TaskSnapshot[]> {
    return [...foldTasks(await this.read()).values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  async get(id: string): Promise<TaskSnapshot | null> {
    return foldTasks(await this.read()).get(id) ?? null;
  }

  /** Create an open task. Blockers must already exist — a typo'd dependency
   * would silently never gate anything. */
  async create(
    title: string,
    detail?: string,
    opts: {
      blockedBy?: string[] | undefined;
      writeScopes?: string[] | undefined;
    } = {},
  ): Promise<TaskBoardResult> {
    return this.withLock(async (tasks) => {
      for (const dep of opts.blockedBy ?? []) {
        if (!tasks.has(dep)) return { ok: false, reason: `unknown dependency task ${dep}` };
      }
      const id = `task_${Math.random().toString(16).slice(2, 10)}`;
      const entry: TaskBoardEntry = {
        kind: "create",
        id,
        title,
        detail,
        ...(opts.blockedBy?.length ? { blockedBy: opts.blockedBy } : {}),
        ...(opts.writeScopes?.length ? { writeScopes: opts.writeScopes } : {}),
        at: Date.now(),
      };
      const wrote = await this.append(entry);
      if (!wrote) return { ok: false, reason: "could not record the task" };
      const task = await this.get(id);
      return { ok: true, reason: `created ${id}`, ...(task ? { task } : {}) };
    });
  }

  /** Claim an open task for `owner`, atomically. Fails when already claimed or
   * done, when unknown, or while a blocker is unfinished. Overlapping write
   * scopes with other claimed tasks produce warnings, not a refusal — the
   * merge layer reconciles real file conflicts structurally. */
  async claim(id: string, owner: string): Promise<TaskBoardResult> {
    return this.withLock(async (tasks) => {
      const task = tasks.get(id);
      if (!task) return { ok: false, reason: `unknown task ${id}` };
      if (task.status !== "open") {
        return {
          ok: false,
          reason: task.status === "claimed" ? `task ${id} is already claimed by ${task.owner}` : `task ${id} is already done`,
          task,
        };
      }
      const blockers = task.blockedBy.map((dep) => ({ dep, t: tasks.get(dep) })).filter((x) => x.t && x.t.status !== "done");
      if (blockers.length > 0) {
        return {
          ok: false,
          reason: `task ${id} is blocked by unfinished dependencies: ${blockers.map((x) => `${x.dep} (${x.t!.status})`).join(", ")}`,
          task,
        };
      }
      const wrote = await this.append({
        kind: "claim",
        id,
        owner,
        at: Date.now(),
      });
      if (!wrote) return { ok: false, reason: "could not record the claim", task };
      const warnings: string[] = [];
      for (const other of tasks.values()) {
        if (other.id !== id && other.status === "claimed" && other.writeScopes.length > 0 && scopesOverlap(task.writeScopes, other.writeScopes)) {
          warnings.push(`write scopes overlap with ${other.id} (owner ${other.owner}): coordinate before editing shared paths`);
        }
      }
      const next = await this.get(id);
      return {
        ok: true,
        reason: `claimed ${id}`,
        ...(next ? { task: next } : { task }),
        ...(warnings.length ? { warnings } : {}),
      };
    });
  }

  /** Release a claim back to open — the owner realised it cannot finish the
   * task, so a peer may pick it up. */
  async release(id: string, owner: string): Promise<TaskBoardResult> {
    return this.guardedWrite(id, owner, async (task) => {
      if (task.status !== "claimed") return { ok: false, reason: `task ${id} is not claimed`, task };
      const wrote = await this.append({
        kind: "release",
        id,
        owner,
        at: Date.now(),
      });
      return wrote ? { ok: true, reason: `released ${id}` } : { ok: false, reason: "could not record the release", task };
    });
  }

  /** Mark a task done. Only its current owner may complete it. */
  async complete(id: string, owner: string, result?: string): Promise<TaskBoardResult> {
    return this.guardedWrite(id, owner, async (task) => {
      if (task.status === "done") return { ok: false, reason: `task ${id} is already done`, task };
      if (task.status !== "claimed") return { ok: false, reason: `task ${id} is not claimed`, task };
      const wrote = await this.append({
        kind: "complete",
        id,
        owner,
        result,
        at: Date.now(),
      });
      return wrote ? { ok: true, reason: `completed ${id}` } : { ok: false, reason: "could not record completion", task };
    });
  }

  /** Append a progress note to a task. Only its current owner may update it. */
  async update(id: string, owner: string, note: string): Promise<TaskBoardResult> {
    return this.guardedWrite(id, owner, async (task) => {
      const wrote = await this.append({
        kind: "update",
        id,
        owner,
        note,
        at: Date.now(),
      });
      return wrote ? { ok: true, reason: `updated ${id}` } : { ok: false, reason: "could not record the note", task };
    });
  }

  /** Reopen a done task (coordinator action — e.g. review found the result
   * insufficient). Goes back to open; the result and owner are cleared. */
  async reopen(id: string): Promise<TaskBoardResult> {
    return this.withLock(async (tasks) => {
      const task = tasks.get(id);
      if (!task) return { ok: false, reason: `unknown task ${id}` };
      if (task.status !== "done") return { ok: false, reason: `task ${id} is not done`, task };
      const wrote = await this.append({ kind: "reopen", id, at: Date.now() });
      return wrote ? { ok: true, reason: `reopened ${id}` } : { ok: false, reason: "could not record the reopen", task };
    });
  }

  /** Remove a task from the board (tombstone). Dependents keep referencing a
   * now-unknown blocker, which `claim` treats as unsatisfied — delete blockers
   * only when their dependents are done or deleted too. */
  async remove(id: string): Promise<TaskBoardResult> {
    return this.withLock(async (tasks) => {
      const task = tasks.get(id);
      if (!task) return { ok: false, reason: `unknown task ${id}` };
      const wrote = await this.append({ kind: "delete", id, at: Date.now() });
      return wrote ? { ok: true, reason: `deleted ${id}` } : { ok: false, reason: "could not record the deletion", task };
    });
  }

  /** Owner-gated mutation helper: reads under the lock, checks ownership,
   * then runs the specific write. */
  private async guardedWrite(id: string, owner: string, write: (task: TaskSnapshot) => Promise<TaskBoardResult>): Promise<TaskBoardResult> {
    return this.withLock(async (tasks) => {
      const task = tasks.get(id);
      if (!task) return { ok: false, reason: `unknown task ${id}` };
      if (task.owner !== owner) {
        return { ok: false, reason: `task ${id} is not claimed by you`, task };
      }
      const r = await write(task);
      if (r.ok && !r.task) r.task = (await this.get(id)) ?? task;
      return r;
    });
  }

  /** mkdir-based mutual exclusion across processes AND async tasks in this
   * process (mkdir is atomic on POSIX). A lock abandoned by a crashed process
   * goes stale after 30s and is reclaimed — the worst case of a wrong reclaim
   * is one lost append, never corruption, because entries fold idempotently. */
  private async withLock<T>(fn: (tasks: Map<string, TaskSnapshot>) => Promise<T>): Promise<T> {
    await mkdir(dirname(this.file), { recursive: true });
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
      try {
        await mkdir(this.lockDir);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        // Windows reports EPERM/EACCES/EBUSY when a competing holder removes
        // the lock directory between mkdir attempts; all are contention, not
        // a fatal path error, and the stat below distinguishes stale/vanished.
        const contended = code === "EEXIST" || code === "EPERM" || code === "EACCES" || code === "EBUSY";
        if (!contended) throw err;
        try {
          const st = await stat(this.lockDir);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
            await rm(this.lockDir, { recursive: true, force: true });
            continue;
          }
        } catch {
          // lock vanished between mkdir and stat — retry after yielding.
          if (code !== "EEXIST") await new Promise((r) => setTimeout(r, 5));
          continue;
        }
        if (Date.now() > deadline) {
          throw new Error("task board lock timeout — another process is holding it");
        }
        await new Promise((r) => setTimeout(r, 10 + Math.random() * 20));
      }
    }
    try {
      return await fn(foldTasks(await this.read()));
    } finally {
      await rm(this.lockDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async read(): Promise<TaskBoardEntry[]> {
    try {
      const raw = await readFile(this.file, "utf-8");
      const out: TaskBoardEntry[] = [];
      for (const line of raw.split("\n")) {
        const t = line.trim();
        if (t === "") continue;
        try {
          out.push(JSON.parse(t) as TaskBoardEntry);
        } catch {
          /* skip a corrupt line, keep the rest */
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  private async append(entry: TaskBoardEntry): Promise<boolean> {
    try {
      await mkdir(dirname(this.file), { recursive: true });
      await appendFile(this.file, `${JSON.stringify(entry)}\n`, "utf-8");
      return true;
    } catch {
      return false;
    }
  }
}

// Registry for background image-generation jobs. The in-memory map drives the
// live fast path; a small project-state metadata record is the durable outbox
// used when the owning session object was closed before completion. Unlike
// bash children these are HTTP calls, so a process restart cancels the work —
// stale running rows recover as failed rather than pretending they may finish.

import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { projectStatePath } from "@codepilot/platform/projectState.js";

type ImageJobStatus = "running" | "done" | "failed";

export interface ImageJobMeta {
  id: string;
  cwd: string;
  /** Which media family produced the job — completion steering formats differ. */
  kind: "image" | "video";
  /** Owning top-level session when the tool context carried one. Lets a later
   * reopen recover a completion that fired while that session was disposed. */
  ownerSessionId?: string | undefined;
  /** Shortened prompt for UI/steering text. */
  promptExcerpt: string;
  /** Workspace-relative output path the job writes to. */
  outputRel: string;
  status: ImageJobStatus;
  startedAt: number;
  finishedAt?: number | undefined;
  /** Final workspace-relative paths, one per generated candidate (extension
   * follows the real media type). */
  resultPaths?: string[] | undefined;
  /** Legacy single-path field in records written before multi-candidate
   * support — read tolerance only, never written. */
  resultPath?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
  error?: string | undefined;
}

interface Registry {
  jobs: Map<string, ImageJobMeta>;
  listeners: Set<(meta: ImageJobMeta) => void>;
}

const registries = new Map<string, Registry>();

function registryFor(cwd: string): Registry {
  let r = registries.get(cwd);
  if (!r) {
    r = { jobs: new Map(), listeners: new Set() };
    registries.set(cwd, r);
  }
  return r;
}

function imageJobsDir(cwd: string): string {
  return projectStatePath(cwd, "image-jobs");
}

const imageMetaWriteChains = new Map<string, Promise<void>>();

async function persistImageJobMeta(meta: ImageJobMeta): Promise<void> {
  // Snapshot first, then serialize writes per job. Without the chain a fast
  // terminal write can be overwritten by the still-in-flight initial
  // "running" write, making a completed generation recover as interrupted.
  const snapshot = JSON.stringify(meta, null, 2);
  const key = `${meta.cwd}\0${meta.id}`;
  const write = (imageMetaWriteChains.get(key) ?? Promise.resolve()).then(async () => {
    try {
      await mkdir(imageJobsDir(meta.cwd), { recursive: true });
      await writeFile(join(imageJobsDir(meta.cwd), `${meta.id}.json`), snapshot, "utf-8");
    } catch {
      /* best-effort: the live listener remains the primary fast path */
    }
  });
  imageMetaWriteChains.set(key, write);
  try {
    await write;
  } finally {
    if (imageMetaWriteChains.get(key) === write) imageMetaWriteChains.delete(key);
  }
}

/** Start an image job: runs `work` detached and reports its outcome to
 * completion listeners. The work function receives the job id so the output
 * file name can carry it, and returns the final relative path plus optional
 * pixel dimensions. */
export function spawnImageJob(
  cwd: string,
  spec: {
    prompt: string;
    outputRel: string;
    kind?: "image" | "video" | undefined;
    ownerSessionId?: string | undefined;
    work: (jobId: string) => Promise<{
      resultPaths: string[];
      width?: number | undefined;
      height?: number | undefined;
    }>;
  },
): ImageJobMeta {
  const r = registryFor(cwd);
  const id = randomUUID().slice(0, 8);
  const meta: ImageJobMeta = {
    id,
    cwd,
    kind: spec.kind ?? "image",
    ...(spec.ownerSessionId ? { ownerSessionId: spec.ownerSessionId } : {}),
    promptExcerpt: spec.prompt.replace(/\s+/g, " ").trim().slice(0, 80),
    outputRel: spec.outputRel,
    status: "running",
    startedAt: Date.now(),
  };
  r.jobs.set(id, meta);
  void persistImageJobMeta(meta);
  void spec
    .work(id)
    .then((result) => {
      meta.status = "done";
      meta.finishedAt = Date.now();
      meta.resultPaths = result.resultPaths;
      if (result.width !== undefined) meta.width = result.width;
      if (result.height !== undefined) meta.height = result.height;
    })
    .catch((err: unknown) => {
      meta.status = "failed";
      meta.finishedAt = Date.now();
      meta.error = err instanceof Error ? err.message : String(err);
    })
    .then(async () => {
      // Persist before fanout: if the owning session has no live listener (or
      // the process exits immediately after this tick), the terminal record is
      // still recoverable from the project-state outbox.
      await persistImageJobMeta(meta);
      for (const listener of r.listeners) {
        try {
          listener({ ...meta });
        } catch {
          /* a broken listener must not eat the others */
        }
      }
    });
  return meta;
}

/** Register a listener fired when any image job in this cwd finishes.
 * Returns an unsubscribe function — same shape as the bash-job channel. */
export function onImageJobCompletion(cwd: string, listener: (meta: ImageJobMeta) => void): () => void {
  const r = registryFor(cwd);
  r.listeners.add(listener);
  return () => r.listeners.delete(listener);
}

/** Snapshot of jobs in this cwd, newest first — for `/jobs`-style surfaces. */
export function listImageJobs(cwd: string): ImageJobMeta[] {
  return [...registryFor(cwd).jobs.values()].map((m) => ({ ...m })).sort((a, b) => b.startedAt - a.startedAt);
}

/** Terminal image jobs owned by `ownerSessionId` that a reopened session should
 * consider for delivery. Running rows recovered from disk without a matching
 * live in-process job are generation failures: process exit cancels the HTTP
 * work even though the stale metadata still says running. */
export async function recoverableImageJobCompletions(cwd: string, ownerSessionId: string): Promise<ImageJobMeta[]> {
  const recovered = new Map<string, ImageJobMeta>();
  const liveRegistry = registries.get(cwd);
  for (const live of liveRegistry?.jobs.values() ?? []) {
    if (live.ownerSessionId !== ownerSessionId) continue;
    if (live.status !== "running") recovered.set(live.id, { ...live });
  }
  let files: string[] = [];
  try {
    files = await readdir(imageJobsDir(cwd));
  } catch {
    return [...recovered.values()].sort((a, b) => a.startedAt - b.startedAt);
  }
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const meta = JSON.parse(await readFile(join(imageJobsDir(cwd), file), "utf-8")) as ImageJobMeta;
      if (meta.ownerSessionId !== ownerSessionId) continue;
      if (meta.status !== "running") {
        if (!recovered.has(meta.id)) recovered.set(meta.id, meta);
        continue;
      }
      const live = liveRegistry?.jobs.get(meta.id);
      if (live?.status === "running") continue;
      if (!recovered.has(meta.id)) {
        recovered.set(meta.id, {
          ...meta,
          status: "failed",
          finishedAt: Date.now(),
          error: "CodePilot stopped before this generation completed; the work was cancelled with the process",
        });
      }
    } catch {
      /* ignore malformed job metadata */
    }
  }
  return [...recovered.values()].sort((a, b) => a.startedAt - b.startedAt);
}

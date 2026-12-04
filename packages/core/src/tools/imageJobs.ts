// In-memory registry for background image-generation jobs. Unlike bash jobs
// these are HTTP calls rather than child processes, so there is nothing to
// persist or reap: a process restart ends the fetch with it, and the registry
// is rebuilt empty. Completion fans out to listeners so the session can steer
// the result into the agent loop without the model polling.

import { randomUUID } from "node:crypto";

export type ImageJobStatus = "running" | "done" | "failed";

export interface ImageJobMeta {
  id: string;
  cwd: string;
  /** Which media family produced the job — completion steering formats differ. */
  kind: "image" | "video";
  /** Shortened prompt for UI/steering text. */
  promptExcerpt: string;
  /** Workspace-relative output path the job writes to. */
  outputRel: string;
  status: ImageJobStatus;
  startedAt: number;
  finishedAt?: number;
  /** Final workspace-relative path (extension follows the real media type). */
  resultPath?: string;
  width?: number;
  height?: number;
  error?: string;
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

/** Start an image job: runs `work` detached and reports its outcome to
 * completion listeners. The work function receives the job id so the output
 * file name can carry it, and returns the final relative path plus optional
 * pixel dimensions. */
export function spawnImageJob(
  cwd: string,
  spec: {
    prompt: string;
    outputRel: string;
    kind?: "image" | "video";
    work: (jobId: string) => Promise<{ resultPath: string; width?: number; height?: number }>;
  },
): ImageJobMeta {
  const r = registryFor(cwd);
  const id = randomUUID().slice(0, 8);
  const meta: ImageJobMeta = {
    id,
    cwd,
    kind: spec.kind ?? "image",
    promptExcerpt: spec.prompt.replace(/\s+/g, " ").trim().slice(0, 80),
    outputRel: spec.outputRel,
    status: "running",
    startedAt: Date.now(),
  };
  r.jobs.set(id, meta);
  void spec
    .work(id)
    .then((result) => {
      meta.status = "done";
      meta.finishedAt = Date.now();
      meta.resultPath = result.resultPath;
      if (result.width !== undefined) meta.width = result.width;
      if (result.height !== undefined) meta.height = result.height;
    })
    .catch((err: unknown) => {
      meta.status = "failed";
      meta.finishedAt = Date.now();
      meta.error = err instanceof Error ? err.message : String(err);
    })
    .finally(() => {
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
export function onImageJobCompletion(
  cwd: string,
  listener: (meta: ImageJobMeta) => void,
): () => void {
  const r = registryFor(cwd);
  r.listeners.add(listener);
  return () => r.listeners.delete(listener);
}

/** Snapshot of jobs in this cwd, newest first — for `/jobs`-style surfaces. */
export function listImageJobs(cwd: string): ImageJobMeta[] {
  return [...registryFor(cwd).jobs.values()]
    .map((m) => ({ ...m }))
    .sort((a, b) => b.startedAt - a.startedAt);
}

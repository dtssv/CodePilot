// Background job registry for the bash tool, keyed by cwd (shared by bash/
// bash_output/bash_kill). Jobs are detached children streaming to
// `~/.codepilot/projects/<hash>/jobs/`. User Stop and session dispose
// cascade-stop jobs owned by that session; engine exit cascade-stops the
// rest. A hard engine kill skips that hook, so the next engine reaps leftover
// trees from the process ledger.
// Stale "running" jobs whose process is already gone load as "unknown".

import { JOB_DISPLAY_TOOLS } from "@codepilot/kernel/jobDisplay.js";
export { JOB_DISPLAY_TOOLS };
import { appendFileSync, createWriteStream, existsSync, mkdirSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { type ChildProcess } from "node:child_process";
import { projectStatePath } from "@codepilot/platform/projectState.js";
import { modelShellEnv, type ShellEnvOptions } from "@codepilot/sandbox/sandbox.js";
import { spawnShellCommand } from "./bashProcess.js";
import { spawnPtyCommand, type IPty } from "./ptyProcess.js";
import { pruneOldJobs } from "./bashJobLogs.js";
import { killBashProcessTree } from "./bashKillTree.js";
import { killOwnedBashProcesses, noteBashProcessJob, recordBashProcess, releaseBashProcess } from "./bashProcessLedger.js";

export interface JobMeta {
  id: string;
  command: string;
  /** The user-facing command (before sandbox wrapping). The `command` field
   * holds the actual spawned string, which for sandboxed jobs is a long
   * `sandbox-exec -p '...'` wrapper that is useless to show. Prefer this for
   * any UI/steering text. Falls back to `command` when absent. */
  displayCommand?: string | undefined;
  cwd: string;
  /** Session (or sub-agent) that started this job. The registry is keyed only
   * by cwd, so parallel sub-agents sharing a fallback cwd would otherwise be
   * able to reach each other's jobs. `write_stdin` checks this to refuse
   * cross-owner writes. Absent when a persisted job lacks the field (and in
   * minimal contexts); treated as "unowned" (no restriction). */
  ownerSessionId?: string | undefined;
  pid?: number | undefined;
  startedAt: string;
  status: "running" | "exited" | "killed" | "failed" | "unknown";
  exitCode?: number | null | undefined;
  finishedAt?: string | undefined;
  sandboxed: boolean;
  sandboxBackend: string;
  /** Durable form of suppressCompletionSteer: the model already observed or
   * explicitly caused this terminal transition, so reopen recovery must not
   * manufacture a second completion notice. */
  completionNoticeSuppressed?: boolean | undefined;
}

interface BackgroundJob {
  meta: JobMeta;
  /** Pipe-backed child (adopted FG timeout, or PTY fallback). */
  proc?: ChildProcess | undefined;
  /** Interactive PTY session (preferred for run_in_background + write_stdin). */
  pty?: IPty | undefined;
  logPath: string;
  metaPath: string;
  /** Resolves after terminal process output has been flushed to the durable log. */
  logFlushed?: Promise<void> | undefined;
  /**
   * Skip session completion steer when the model already observed this job
   * via `bash_output` (terminal status) or explicitly `bash_kill`'d it — so
   * the same tail is not steered back into context after an explicit read.
   */
  suppressCompletionSteer?: boolean | undefined;
}

export interface Registry {
  jobs: Map<string, BackgroundJob>;
  /** Listeners fired when a job transitions to a terminal state. */
  completionListeners: Set<(meta: JobMeta) => void>;
}

const registries = new Map<string, Registry>();

/** Default grace between SIGTERM and SIGKILL for a single job. */
const KILL_GRACE_MS = 2000;
/** Shorter grace when sweeping all jobs on engine shutdown. */
const KILL_ALL_GRACE_MS = 500;

let exitHookInstalled = false;

export function registryFor(cwd: string): Registry {
  let r = registries.get(cwd);
  if (!r) {
    r = { jobs: new Map(), completionListeners: new Set() };
    registries.set(cwd, r);
  }
  return r;
}

/**
 * Signal the whole process tree (shell + grandchildren like vite/java).
 * Falls back to the direct child when the tree signal cannot be delivered.
 */
function killProcessTree(proc: ChildProcess, sig: NodeJS.Signals): void {
  killBashProcessTree(proc.pid, sig, proc);
}

/** Sync last-resort kill for `process.on("exit")` (no async allowed). */
function killAllJobsSync(): void {
  for (const reg of registries.values()) {
    for (const job of reg.jobs.values()) {
      if (job.meta.status !== "running") continue;
      if (!job.proc && !job.pty) continue;
      job.meta.status = "killed";
      if (job.pty) {
        try {
          job.pty.kill("SIGKILL");
        } catch {
          /* already gone */
        }
        killBashProcessTree(job.pty.pid, "SIGKILL");
      } else if (job.proc) {
        killProcessTree(job.proc, "SIGKILL");
      }
    }
  }
}

function ensureExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    killAllJobsSync();
    killOwnedBashProcesses();
  });
}

/** Register a listener fired when any job in this cwd finishes (exits, is
 * killed, or errors). Returns an unsubscribe function. The session uses
 * this to push a steering message into the agent loop so the model learns
 * the job is done without having to poll. */
export function onJobCompletion(cwd: string, listener: (meta: JobMeta) => void): () => void {
  const r = registryFor(cwd);
  r.completionListeners.add(listener);
  return () => r.completionListeners.delete(listener);
}

export function jobsDir(cwd: string): string {
  return projectStatePath(cwd, "jobs");
}

/** Default retention for finished job logs on disk. */
interface SpawnJobSpec {
  command: string;
  /** User-facing command before sandbox wrapping (for UI/steering text). */
  displayCommand?: string | undefined;
  cwd: string;
  /** Owner session/sub-agent id, stamped onto the job for `write_stdin`
   * ownership checks. Optional — absent → job is unowned (no restriction). */
  ownerSessionId?: string | undefined;
  /** Turn/session abort signal. Abort cascade-stops this job. */
  signal?: AbortSignal | undefined;
  /** Shell executable and args prefix (from the sandbox wrapper). */
  shell: string;
  shellArgs: string[];
  sandboxed: boolean;
  sandboxBackend: string;
  /** `shellEnv` config: optional secret filtering for the job's environment. */
  shellEnv?: ShellEnvOptions | undefined;
  /**
   * Allocate a PTY (default false). Pipe-backed jobs avoid ANSI/CR
   * noise in build logs; set true for interactive prompts + write_stdin.
   */
  tty?: boolean | undefined;
}

/** Spawn a detached background job. PTY only when `tty: true` (default
 * is off); otherwise a pipe-backed child. Falls back to pipes when node-pty
 * is unavailable. Returns the job record immediately. */
export async function spawnBackgroundJob(spec: SpawnJobSpec): Promise<BackgroundJob> {
  ensureExitHook();
  void pruneOldJobs(spec.cwd);
  const env = modelShellEnv(process.env, spec.shellEnv);
  if (spec.tty) {
    const pty = await spawnPtyCommand({
      shell: spec.shell,
      shellArgs: spec.shellArgs,
      command: spec.command,
      cwd: spec.cwd,
      env,
    });
    if (pty) {
      return registerBackgroundJob({
        pty,
        command: spec.command,
        displayCommand: spec.displayCommand,
        cwd: spec.cwd,
        ownerSessionId: spec.ownerSessionId,
        sandboxed: spec.sandboxed,
        sandboxBackend: spec.sandboxBackend,
        signal: spec.signal,
      });
    }
  }
  const proc = spawnShellCommand(spec.command, spec.shell, spec.shellArgs, {
    cwd: spec.cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  return registerBackgroundJob({
    proc,
    command: spec.command,
    displayCommand: spec.displayCommand,
    cwd: spec.cwd,
    ownerSessionId: spec.ownerSessionId,
    sandboxed: spec.sandboxed,
    sandboxBackend: spec.sandboxBackend,
    signal: spec.signal,
  });
}

interface AdoptJobSpec {
  /** Still-running child (typically a foreground bash that hit its wall clock). */
  proc: ChildProcess;
  command: string;
  displayCommand?: string | undefined;
  cwd: string;
  ownerSessionId?: string | undefined;
  sandboxed: boolean;
  sandboxBackend: string;
  /** Bytes already read from stdout/stderr before adoption (written to the log first). */
  initialOutput?: string | undefined;
  signal?: AbortSignal | undefined;
}

/**
 * Register an already-running process as a background job: keep it alive, stream
 * further output to the job log, and fire the same completion listeners as a
 * job started with {@link spawnBackgroundJob}. Used when a foreground bash hits
 * its timeout — the work continues under `bash_output` / completion steer.
 */
export async function adoptBackgroundJob(spec: AdoptJobSpec): Promise<BackgroundJob> {
  ensureExitHook();
  return registerBackgroundJob(spec);
}

async function registerBackgroundJob(spec: {
  proc?: ChildProcess | undefined;
  pty?: IPty | undefined;
  command: string;
  displayCommand?: string | undefined;
  cwd: string;
  ownerSessionId?: string | undefined;
  sandboxed: boolean;
  sandboxBackend: string;
  initialOutput?: string | undefined;
  signal?: AbortSignal | undefined;
}): Promise<BackgroundJob> {
  if (!spec.proc && !spec.pty) {
    throw new Error("registerBackgroundJob: need proc or pty");
  }
  const id = `job_${randomUUID().slice(0, 8)}`;
  mkdirSync(jobsDir(spec.cwd), { recursive: true });
  const logPath = join(jobsDir(spec.cwd), `${id}.log`);
  const metaPath = join(jobsDir(spec.cwd), `${id}.json`);

  if (spec.initialOutput && spec.initialOutput.length > 0) {
    // Persist already-captured output before the job is returned: a caller can
    // poll immediately, and a stream write would still be buffered.
    appendFileSync(logPath, spec.initialOutput);
  }
  const log = createWriteStream(logPath, { flags: "a" });

  const pid = spec.pty?.pid ?? spec.proc?.pid ?? undefined;
  if (pid) {
    recordBashProcess(pid);
    noteBashProcessJob(pid, metaPath);
  }
  const meta: JobMeta = {
    id,
    command: spec.command,
    displayCommand: spec.displayCommand ?? spec.command,
    cwd: spec.cwd,
    ownerSessionId: spec.ownerSessionId,
    pid,
    startedAt: new Date().toISOString(),
    status: "running",
    sandboxed: spec.sandboxed,
    sandboxBackend: spec.sandboxBackend,
  };
  let resolveLogFlushed: (() => void) | undefined;
  const logFlushed = new Promise<void>((resolve) => {
    resolveLogFlushed = resolve;
  });
  const job: BackgroundJob = {
    meta,
    proc: spec.proc,
    pty: spec.pty,
    logPath,
    metaPath,
    logFlushed,
  };
  registryFor(spec.cwd).jobs.set(id, job);

  let completionFired = false;
  const complete = (status: JobMeta["status"], code: number | null): void => {
    if (completionFired) return;
    completionFired = true;
    if (meta.status === "running") meta.status = status;
    meta.exitCode = code;
    meta.finishedAt = new Date().toISOString();
    releaseBashProcess(pid);
    log.end();
    // `close` fires after stdout/stderr have been consumed, but the file write
    // stream can still have those final bytes buffered. Terminal persistence
    // and completion notification wait for the durable log flush so readers
    // never see an exited job whose evidence is missing.
    log.once("close", () => {
      resolveLogFlushed?.();
      void persistMeta(job);
      fireCompletion(spec.cwd, meta);
    });
  };

  if (spec.pty) {
    // A PTY merges stdout/stderr into one stream.
    spec.pty.onData((data) => log.write(data));
    spec.pty.onExit(({ exitCode }) => complete(meta.status === "killed" ? "killed" : "exited", exitCode ?? null));
    bindJobAbort(job, spec.signal);
    await persistMeta(job);
    return job;
  }

  const proc = spec.proc!;
  // Drop any prior data listeners (e.g. the foreground runCommand buffers) so
  // only the job log consumes further chunks. This handoff happens before the
  // first await; a fast job must not close its pipes while nobody consumes them.
  proc.stdout?.removeAllListeners("data");
  proc.stderr?.removeAllListeners("data");
  proc.stdout?.on("data", (b: Buffer) => log.write(b));
  proc.stderr?.on("data", (b: Buffer) => log.write(b));

  // Append listeners; a prior foreground runner may also listen but should be settled.
  proc.on("close", (code) => complete(meta.status === "killed" ? "killed" : "exited", code));
  proc.on("error", () => complete("failed", null));

  bindJobAbort(job, spec.signal);
  await persistMeta(job);
  return job;
}

function bindJobAbort(job: BackgroundJob, signal: AbortSignal | undefined): void {
  if (!signal) return;
  const onAbort = (): void => {
    job.suppressCompletionSteer = true;
    job.meta.completionNoticeSuppressed = true;
    void terminateJob(job, KILL_GRACE_MS);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
}

function fireCompletion(cwd: string, meta: JobMeta): void {
  const r = registries.get(cwd);
  if (!r) return;
  for (const l of r.completionListeners) {
    try {
      l(meta);
    } catch {
      /* listener errors must not crash the close handler */
    }
  }
}

/** Mark that the model already saw this job finish (poll) or killed it — skip steer. */
export function suppressJobCompletionSteer(cwd: string, id: string): void {
  const job = registryFor(cwd).jobs.get(id);
  if (!job) return;
  job.suppressCompletionSteer = true;
  job.meta.completionNoticeSuppressed = true;
  void persistMeta(job);
}

/** Whether session-lifecycle should skip the completion steer for this job. */
export function isJobCompletionSteerSuppressed(cwd: string, id: string): boolean {
  const job = registryFor(cwd).jobs.get(id);
  return job?.suppressCompletionSteer === true || job?.meta.completionNoticeSuppressed === true;
}

/** Look up a live job; if absent in memory, try loading metadata from disk. */
export async function getJob(cwd: string, id: string): Promise<BackgroundJob | null> {
  const live = registryFor(cwd).jobs.get(id);
  if (live) return live;
  const metaPath = join(jobsDir(cwd), `${id}.json`);
  if (!existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(await readFile(metaPath, "utf-8")) as JobMeta;
    // The process that owned it is gone (CodePilot restarted) — we can no
    // longer know its true state.
    if (meta.status === "running") meta.status = "unknown";
    return {
      meta,
      logPath: join(jobsDir(cwd), `${id}.log`),
      metaPath,
    };
  } catch {
    return null;
  }
}

/** Terminal jobs owned by `ownerSessionId` that a reopened session should
 * consider for completion delivery. Unlike image generation, a crashed engine
 * cannot prove a detached child died, so stale `running`/`unknown` rows are not
 * turned into completion notices; only explicit terminal states qualify. */
export async function recoverableJobCompletions(cwd: string, ownerSessionId: string): Promise<JobMeta[]> {
  const terminal = (status: JobMeta["status"]) => status === "exited" || status === "killed" || status === "failed";
  const recovered = new Map<string, JobMeta>();
  const liveRegistry = registries.get(cwd);
  for (const job of liveRegistry?.jobs.values() ?? []) {
    if (job.meta.ownerSessionId !== ownerSessionId) continue;
    if (!terminal(job.meta.status)) continue;
    if (job.suppressCompletionSteer || job.meta.completionNoticeSuppressed) continue;
    recovered.set(job.meta.id, { ...job.meta });
  }
  let files: string[] = [];
  try {
    files = await readdir(jobsDir(cwd));
  } catch {
    return [...recovered.values()].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  }
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const meta = JSON.parse(await readFile(join(jobsDir(cwd), file), "utf-8")) as JobMeta;
      if (meta.ownerSessionId !== ownerSessionId) continue;
      if (!terminal(meta.status)) continue;
      if (meta.completionNoticeSuppressed) continue;
      if (!recovered.has(meta.id)) recovered.set(meta.id, meta);
    } catch {
      /* ignore malformed job metadata */
    }
  }
  return [...recovered.values()].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}

/** List all jobs known to this session (live registry only). */
export function listJobs(cwd: string): JobMeta[] {
  return [...registryFor(cwd).jobs.values()].map((j) => j.meta);
}

/** Tools whose model input is only a `job_id` (opaque to the UI without the
 * underlying shell command). */

/**
 * Attach `command` + `status` onto a job-tool input for UI / permission copy.
 * Fail-soft: unknown job or missing `job_id` returns `input` unchanged.
 * Does not remove `job_id` — callers that parse the schema still see it.
 */
export async function attachJobCommandForDisplay(cwd: string, input: unknown): Promise<unknown> {
  if (!input || typeof input !== "object") return input;
  const o = input as Record<string, unknown>;
  if (typeof o.job_id !== "string" || !o.job_id) return input;
  if (typeof o.command === "string" && o.command.trim()) return input;
  const job = await getJob(cwd, o.job_id);
  if (!job) return input;
  return {
    ...o,
    command: job.meta.displayCommand ?? job.meta.command,
    status: job.meta.status,
  };
}

/**
 * Build an actionable "unknown job" error: list jobs that actually exist this
 * session (with status) rather than a dead-end bare id, so the model can
 * recover instead of stalling on a hallucinated placeholder.
 */
export function describeUnknownJob(cwd: string, requestedId: string): string {
  const jobs = listJobs(cwd);
  if (jobs.length === 0) {
    return (
      `unknown job: ${requestedId}. No background jobs are running in this ` +
      `session. A job id is returned by \`bash\` when you pass ` +
      `\`run_in_background: true\` (e.g. "started background job job_xxxx"); ` +
      `start one that way before polling.`
    );
  }
  const lines = jobs
    .map((j) => {
      const exit = j.exitCode !== undefined && j.exitCode !== null ? ` (exit ${j.exitCode})` : "";
      const cmd = j.command.replace(/\s+/g, " ").trim().slice(0, 60);
      return `  - ${j.id}: ${j.status}${exit} — ${cmd}`;
    })
    .join("\n");
  return (
    `unknown job: ${requestedId}. It does not match any background job in this ` +
    `session — did you use a placeholder id? The real id is in the \`bash\` ` +
    `result that started the job. Current jobs:\n${lines}`
  );
}

/** Kill a job (process-group SIGTERM, then SIGKILL after grace). */
export async function killJob(cwd: string, id: string): Promise<boolean> {
  const job = registryFor(cwd).jobs.get(id);
  if (!job || job.meta.status !== "running") return false;
  if (!job.proc && !job.pty) return false;
  // Model-initiated kill: the kill tool_result already tells the model; don't
  // also steer a completion notice with the same log tail.
  job.suppressCompletionSteer = true;
  job.meta.completionNoticeSuppressed = true;
  await terminateJob(job, KILL_GRACE_MS);
  return true;
}

/** Cascade-stop running jobs owned by one session. User Stop and dispose use this. */
export async function killJobsOwnedBy(cwd: string, ownerSessionId: string): Promise<number> {
  const running: BackgroundJob[] = [];
  for (const job of registryFor(cwd).jobs.values()) {
    if (job.meta.status !== "running" || (!job.proc && !job.pty)) continue;
    if (job.meta.ownerSessionId !== ownerSessionId) continue;
    job.suppressCompletionSteer = true;
    job.meta.completionNoticeSuppressed = true;
    running.push(job);
  }
  await Promise.all(running.map((job) => terminateJob(job, KILL_GRACE_MS)));
  return running.length;
}

/**
 * Cascade-stop every running background job. Engine process exit uses this.
 * @returns number of jobs signaled.
 */
export async function killAllJobs(): Promise<number> {
  const running: BackgroundJob[] = [];
  for (const reg of registries.values()) {
    for (const job of reg.jobs.values()) {
      if (job.meta.status === "running" && (job.proc || job.pty)) running.push(job);
    }
  }
  await Promise.all(running.map((job) => terminateJob(job, KILL_ALL_GRACE_MS)));
  killOwnedBashProcesses();
  return running.length;
}

async function terminateJob(job: BackgroundJob, graceMs: number): Promise<void> {
  if (job.meta.status !== "running") return;
  if (!job.proc && !job.pty) return;
  job.meta.status = "killed";
  if (job.pty) {
    const pty = job.pty;
    try {
      pty.kill("SIGTERM");
    } catch {
      /* already gone */
    }
    killBashProcessTree(pty.pid, "SIGTERM");
    await Promise.race([
      new Promise<void>((resolve) => {
        pty.onExit(() => resolve());
      }),
      new Promise<void>((resolve) => setTimeout(resolve, graceMs)),
    ]);
    // Still in registry as running completion may race; escalate if needed.
    try {
      pty.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    killBashProcessTree(pty.pid, "SIGKILL");
    await persistMeta(job);
    return;
  }
  const proc = job.proc!;
  killProcessTree(proc, "SIGTERM");
  await Promise.race([
    new Promise<void>((resolve) => {
      proc.once("close", () => resolve());
    }),
    new Promise<void>((resolve) => setTimeout(resolve, graceMs)),
  ]);
  // Still alive after grace → escalate.
  if (proc.exitCode === null && proc.signalCode === null) {
    killProcessTree(proc, "SIGKILL");
  }
  await persistMeta(job);
}

/** Why a stdin write did not happen. Distinct cases, because the caller's
 * advice differs: an exited job is never worth retrying, a closed stdin
 * means the process stopped reading, and a failed write may be transient. */
export type WriteJobStdinResult =
  | { ok: true }
  | { ok: false; reason: "no-such-job" }
  | { ok: false; reason: "not-running"; status: JobMeta["status"] }
  | { ok: false; reason: "no-stdin" }
  | { ok: false; reason: "write-failed"; message: string };

/**
 * Write data to a background job's stdin / PTY (for interactive processes).
 * Status is re-checked here since a job can exit between the caller's check
 * and the write. `appendNewline` (default true) appends `\n`; false for raw.
 */
export async function writeJobStdin(cwd: string, id: string, data: string, opts: { appendNewline?: boolean | undefined } = {}): Promise<WriteJobStdinResult> {
  const job = registryFor(cwd).jobs.get(id);
  if (!job || (!job.proc && !job.pty)) return { ok: false, reason: "no-such-job" };
  if (job.meta.status !== "running") {
    return { ok: false, reason: "not-running", status: job.meta.status };
  }
  const payload = opts.appendNewline === false ? data : `${data}\n`;

  if (job.pty) {
    try {
      job.pty.write(payload);
      return { ok: true };
    } catch (err) {
      if (job.meta.status !== "running") {
        return { ok: false, reason: "not-running", status: job.meta.status };
      }
      return {
        ok: false,
        reason: "write-failed",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const stdin = job.proc!.stdin;
  if (!stdin || stdin.destroyed) return { ok: false, reason: "no-stdin" };
  // A dead child makes the pipe raise EPIPE asynchronously: the error
  // listener must be attached up front (and kept until the job ends) so it
  // never surfaces as an uncaught "error" event on the stream.
  if (!stdin.listenerCount("error")) {
    stdin.on("error", () => {
      /* write failures are reported via the write callback below */
    });
  }
  return new Promise<WriteJobStdinResult>((resolve) => {
    // Node's stream write callback receives `null` (not undefined) on success.
    stdin.write(payload, (err) => {
      if (err == null) {
        resolve({ ok: true });
        return;
      }
      // The write lost a race with the process exiting: report the job's
      // state, which is what the caller can act on.
      if (job.meta.status !== "running") {
        resolve({ ok: false, reason: "not-running", status: job.meta.status });
        return;
      }
      resolve({ ok: false, reason: "write-failed", message: err.message });
    });
  });
}

/**
 * Refuse cross-owner job access when both the job and the caller carry a
 * session id (parallel sub-agents sharing a cwd).
 */
export function assertJobOwner(job: BackgroundJob, sessionId: string | undefined): string | null {
  if (job.meta.ownerSessionId && sessionId && job.meta.ownerSessionId !== sessionId) {
    return `job ${job.meta.id} belongs to a different agent and cannot be accessed from here`;
  }
  return null;
}

/** Soft ceiling on bytes returned from a job log (line tails alone can still
 * blow context when a single line is megabytes of JSON). */
const jobMetaWriteChains = new Map<string, Promise<void>>();

async function persistMeta(job: BackgroundJob): Promise<void> {
  // Snapshot first, then serialize writes per job. Recovery depends on the
  // terminal/suppressed state not being overwritten by an earlier in-flight
  // "running" write.
  const snapshot = JSON.stringify(job.meta, null, 2);
  const write = (jobMetaWriteChains.get(job.metaPath) ?? Promise.resolve()).then(async () => {
    try {
      await mkdir(jobsDir(job.meta.cwd), { recursive: true });
      await writeFile(job.metaPath, snapshot, "utf-8");
    } catch {
      /* best-effort */
    }
  });
  jobMetaWriteChains.set(job.metaPath, write);
  try {
    await write;
  } finally {
    if (jobMetaWriteChains.get(job.metaPath) === write) jobMetaWriteChains.delete(job.metaPath);
  }
}

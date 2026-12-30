// bash tool: run shell commands — foreground (with timeout, truncation and
// artifact spill) or background (detached job, polled via bash_output).
//
// Commands are wrapped in the OS sandbox (seatbelt / bwrap / landlock /
// wsl-bwrap / win32-acl) according to the session's sandbox policy; see
// ../sandbox.js. Dangerous commands are force-asked by the permission engine
// before reaching here.

import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResolvedSandbox, SandboxDenialKind, WrappedCommand } from "@codepilot/contracts/sandbox.js";
import { spillHeadTail } from "@codepilot/kernel/spill.js";
import type { ToolContext, ToolDef, ToolResult } from "@codepilot/kernel/types.js";
import { isReadOnlyCommand } from "@codepilot/permissions/commandSafety.js";
import { refreshGitProtectedSubpaths, resolveSandbox, widenSandboxForDenial, windowsIsmInWslHint, wrapCommand, detectSandboxBackend } from "@codepilot/sandbox/sandbox.js";
import { filesystemEnforced } from "@codepilot/sandbox/capabilityMatrix.js";
import { z } from "zod";
import { adoptBackgroundJob, spawnBackgroundJob } from "./bashJobs.js";
import { runPersistentBash } from "./bashPersistent.js";
import { BashOutputSink } from "./bashOutputSink.js";
import { createByteTail, defaultShell, defaultShellArgs, elideBinaryLines, runCommand, signalNumber } from "./bashProcess.js";
import { type StructuredDenial, structuredSandboxDenial, wslWindowsExecutableDenial } from "./sandboxDenial.js";

/** Foreground wait ceiling. A larger estimate is accepted and capped here so
 * the call still runs; the process continues in the background if it is still
 * going when the wait ends. */
const FOREGROUND_TIMEOUT_MAX_MS = 600_000;
const FOREGROUND_TIMEOUT_DEFAULT_MS = 60_000;
/** Default time a foreground call stays synchronous before yielding a
 * background job id. */
const FOREGROUND_YIELD_DEFAULT_MS = 10_000;

function foregroundTimeoutMs(requested: number | undefined): number {
  return Math.min(requested ?? FOREGROUND_TIMEOUT_DEFAULT_MS, FOREGROUND_TIMEOUT_MAX_MS);
}

function foregroundYieldMs(requested: number | undefined, timeout: number): number {
  const wanted = requested ?? FOREGROUND_YIELD_DEFAULT_MS;
  return Math.min(Math.max(1, wanted), timeout);
}

/** Shell for a one-command jail drop. Under wsl-bwrap the original command was
 * authored for the WSL Linux shell; running the widened retry through the same
 * wsl.exe shell (without bwrap) keeps POSIX pipelines/redirection valid while
 * Windows .exe interop becomes reachable outside the jail. Native Windows
 * sandboxes escalate to cmd.exe instead. */
export function hostEscalationShell(
  previous: WrappedCommand | undefined,
  widenedPolicy: ResolvedSandbox,
): { shell: string; shellArgs: string[] } | undefined {
  if (widenedPolicy.mode !== "off") return undefined;
  if (previous?.backend === "wsl-bwrap") {
    return { shell: "wsl.exe", shellArgs: ["-e", "/bin/sh", "-c"] };
  }
  return { shell: defaultShell(), shellArgs: defaultShellArgs() };
}

const schema = z
  .object({
    command: z.string().describe("Shell command."),
    timeout: z.number().int().positive().optional().describe("Foreground wait ms (default 60s, max 10m)."),
    yield_time_ms: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Return after this many ms if the command is still running (default 10000ms; capped by timeout); it continues as a background job."),
    cwd: z.string().optional().describe("Working directory."),
    shell: z.string().optional().describe("Shell binary override."),
    run_in_background: z.boolean().optional().describe("Detach as background job (bash_output/bash_kill)."),
    tty: z.boolean().optional().describe("Background only: allocate PTY for interactive prompts (enables write_stdin)."),
    escalate_sandbox: z
      .boolean()
      .optional()
      .describe(
        "LAST RESORT: run this one command without OS sandbox. Only when the jail blocks a needed write, network, or host capability; " +
          "retry sandboxed first. Denied escalation: retry without the flag. Pair with justification; does not change session policy.",
      ),
    justification: z.string().optional().describe("Required with escalate_sandbox: one sentence why host access is needed."),
  })
  .superRefine((v, ctx) => {
    if (v.escalate_sandbox === true && !(v.justification && v.justification.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "escalate_sandbox requires a non-empty `justification`",
        path: ["justification"],
      });
    }
  });

/**
 * Block bare `sleep N` (N≥2) in the foreground so the model uses
 * run_in_background instead of burning a turn on a poll delay. Sub-2s sleeps
 * (pacing) and sleeps inside pipelines/scripts are allowed.
 */
export function detectBlockedSleepPattern(command: string): string | null {
  const trimmed = command.trim();
  if (trimmed.length === 0) return null;
  // Every simple segment (split on && / || / ; / newline) — `x; sleep 5` must not slip through.
  const segments = trimmed
    .split(/\s*(?:&&|\|\||;|\n)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const m = /^sleep\s+(\d+)\s*$/.exec(segments[i]!);
    if (!m) continue;
    const secs = parseInt(m[1]!, 10);
    if (secs < 2) continue;
    const rest = segments.slice(i + 1).join("; ");
    return rest ? `sleep ${secs} followed by: ${rest}` : `standalone sleep ${secs}`;
  }
  return null;
}

function denialAdvice(kind: SandboxDenialKind, writableRoots: readonly string[]): string {
  if (kind === "network") {
    return (
      "This looks like a network failure caused by the OS jail (the sandbox restricts network " +
      "egress). If this command legitimately needs the network, retry it with " +
      "`escalate_sandbox: true` and a `justification` — that runs this one command outside the " +
      "sandbox after a user approval prompt. Do not disable the sandbox for the whole session."
    );
  }
  if (kind === "read") {
    return (
      "Read blocked by the OS jail: this session limits reads to the workspace, system " +
      "toolchains and sandbox.readablePaths. Work from files inside those roots, or ask the " +
      "user to add the directory to sandbox.readablePaths."
    );
  }
  return (
    `Write blocked by the OS jail (writable roots: ${writableRoots.join(", ")}). ` +
    'To work outside them: write via write_file/edit_file so the user can "Allow folder", or ' +
    "ask the user to add the directory to sandbox.writablePaths / approve a delivery-root " +
    "expand. If a shell command genuinely needs host access, retry it with " +
    "`escalate_sandbox: true` + a `justification` (runs that one command outside the sandbox " +
    "after a user prompt)."
  );
}

/** Live-preview budget: merged-output tail bytes kept for streaming. Small on
 * purpose — the preview is a progress glance; the tool_result (with artifact
 * spill) is the authoritative output. */
const PREVIEW_CAP = 4096;

/** Inline result budget for foreground bash. Noisy build/test logs carry most
 * signal at the end, so the view is tail-biased and spills earlier than the
 * generic tool default while keeping the first lines for startup failures. */
const BASH_SPILL_THRESHOLD = 4_500;
const BASH_INLINE_HEAD = 600;
const BASH_INLINE_TAIL = 2_800;

/** Minimum interval between live-preview emissions (throttle pattern:
 * output bursts coalesce into one emission per window). */
const PREVIEW_THROTTLE_MS = 100;

type BashInput = z.infer<typeof schema>;
type BashRunResult = Awaited<ReturnType<typeof runCommand>>;

async function executeBackgroundBash(
  input: BashInput,
  ctx: ToolContext,
  wrapped: WrappedCommand,
  shellBin: string,
  shellArgs: string[],
  cwd: string,
  escalated: boolean,
): Promise<ToolResult> {
  const job = await spawnBackgroundJob({
    command: wrapped.command,
    displayCommand: input.command,
    cwd,
    ownerSessionId: ctx.sessionId,
    signal: ctx.signal,
    shell: shellBin,
    shellArgs,
    sandboxed: wrapped.sandboxed,
    sandboxBackend: wrapped.backend,
    shellEnv: ctx.config?.shellEnv,
    // tty defaults false; opt in for interactive write_stdin.
    tty: input.tty === true,
  });
  // Background job controls join the wire only once a job exists; stdin only
  // for interactive jobs, so ordinary sessions never pay for those schemas.
  await ctx.activateDiscoveredTools?.(
    input.tty === true
      ? ["bash_output", "bash_kill", "write_stdin"]
      : ["bash_output", "bash_kill"],
  );
  const ptyNote = input.tty === true && !job.pty ? "\n[pty unavailable — pipe mode]" : "";
  return {
    content:
      `started background job ${job.meta.id} (pid ${job.meta.pid ?? "?"})` +
      `${wrapped.sandboxed ? ` [sandboxed: ${wrapped.backend}]` : escalated ? ` [UNSANDBOXED — escalated]` : ""}` +
      `${ptyNote}\n` +
      `Use bash_output(job_id="${job.meta.id}") to read output, ${input.tty === true ? "write_stdin to send input, " : ""}bash_kill to stop it.`,
    structuredContent: { backgroundJobId: job.meta.id },
  };
}

type BashPreview = {
  onChunk: (chunk: Buffer) => void;
  finish: () => void;
};

function createForegroundPreview(ctx: ToolContext): BashPreview {
  // Live output preview: bounded tail + dirty-flag throttling over the
  // transient-event channel. Emitted only when the tool run carries an event
  // channel AND a call id to correlate with — parallel tool calls
  // (sub-agents) must not cross-attribute output.
  const preview = ctx.emitEvent && ctx.toolCallId ? createByteTail(PREVIEW_CAP) : null;
  let previewOverflow = false;
  let previewBytes = 0;
  let previewDirty = false;
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  let lastPreviewAt = 0;
  const emitPreview = (): void => {
    if (!preview || !ctx.emitEvent || !ctx.toolCallId) return;
    previewDirty = false;
    lastPreviewAt = Date.now();
    const tail = preview.toBuffer().toString("utf-8");
    if (tail.length === 0) return;
    void Promise.resolve(
      ctx.emitEvent({
        type: "bash_output",
        toolCallId: ctx.toolCallId,
        tail,
        truncated: previewOverflow,
      }),
    ).catch(() => {
      /* best-effort — preview never blocks the command */
    });
  };
  const schedulePreview = (): void => {
    if (!preview) return;
    previewDirty = true;
    const delay = PREVIEW_THROTTLE_MS - (Date.now() - lastPreviewAt);
    if (delay <= 0) {
      if (previewTimer) {
        clearTimeout(previewTimer);
        previewTimer = undefined;
      }
      emitPreview();
      return;
    }
    previewTimer ??= setTimeout(() => {
      previewTimer = undefined;
      if (previewDirty) emitPreview();
    }, delay);
  };
  const onChunk = (chunk: Buffer): void => {
    if (!preview) return;
    previewBytes += chunk.length;
    preview.push(chunk);
    // Saturating check — the byte tail caps its memory, overflow only
    // flags that the preview shows the END of a larger stream.
    if (previewBytes > PREVIEW_CAP) previewOverflow = true;
    schedulePreview();
  };
  const finish = (): void => {
    if (previewTimer) {
      clearTimeout(previewTimer);
      previewTimer = undefined;
    }
    // Final flush: output produced inside the last
    // throttle window would otherwise never preview — a real loss for fast
    // commands, and the "tail shows the END" contract depends on it. The
    // tool_result still supersedes in the UI a frame later.
    if (previewDirty) emitPreview();
  };
  return { onChunk, finish };
}

type BashCommandParams = {
  cwd: string;
  timeout: number;
  ctx: ToolContext;
  shell: string;
  shellArgs: string[];
  onOutput: (stream: "out" | "err", chunk: Buffer) => void;
  /** Enables the session-level persistent shell for this foreground call. */
  policy?: ResolvedSandbox | undefined;
  rawCommand?: string | undefined;
  setupPrefix?: string | undefined;
  allowPersistent?: boolean | undefined;
  mayOverlap?: boolean | undefined;
  detachReason?: "timeout" | "yield" | undefined;
};

function runBashCommand(wrapped: WrappedCommand, params: BashCommandParams): Promise<BashRunResult> {
  const runDetached = (): Promise<BashRunResult> =>
    runCommand(wrapped.command, {
      cwd: params.cwd,
      timeout: params.timeout,
      signal: params.ctx.signal,
      shell: params.shell,
      shellArgs: wrapped.shellArgs ?? params.shellArgs,
      shellEnv: params.ctx.config?.shellEnv,
      onTimeout: "detach",
      ...(params.detachReason ? { detachReason: params.detachReason } : {}),
      onOutput: params.onOutput,
    });
  if (params.allowPersistent !== false && params.policy && params.rawCommand !== undefined) {
    const persistent = runPersistentBash({
      sessionId: params.ctx.sessionId,
      cwd: params.cwd,
      command: params.rawCommand,
      ...(params.setupPrefix ? { prefix: params.setupPrefix } : {}),
      timeout: params.timeout,
      ...(params.detachReason ? { detachReason: params.detachReason } : {}),
      signal: params.ctx.signal,
      shell: params.shell,
      shellArgs: params.shellArgs,
      shellEnv: params.ctx.config?.shellEnv,
      policy: params.policy,
      wrapped,
      ...(params.ctx.scratchDir ? { scratchDir: params.ctx.scratchDir } : {}),
      ...(params.mayOverlap ? { mayOverlap: true } : {}),
      onOutput: params.onOutput,
    });
    if (persistent) {
      return persistent.then((result) => result ?? runDetached());
    }
  }
  return runDetached();
}

type ForegroundRun = {
  wrapped: WrappedCommand;
  sink: BashOutputSink;
  r: BashRunResult;
};

type ForegroundRunParams = {
  input: BashInput;
  ctx: ToolContext;
  effectiveCommand: string;
  policy: ResolvedSandbox;
  sinkDir: string;
  shellBin: string;
  shellArgs: string[];
  cwd: string;
  timeout: number;
  detachReason: "timeout" | "yield";
  escalated: boolean;
  onOutput: (stream: "out" | "err", chunk: Buffer) => void;
};

async function retryNetworkEgress(run: ForegroundRun, freshRefusals: readonly string[], params: ForegroundRunParams): Promise<ForegroundRun> {
  // A refused host is reopened only for the hosts the proxy named. Widening
  // the whole network would skip that approval.
  const egress = params.ctx.networkEgress;
  const detached = run.r.reason === "timeout" || run.r.reason === "yield";
  if (!detached && freshRefusals.length > 0 && run.r.code !== 0 && egress && !params.escalated) {
    const approved = await egress.approve([...freshRefusals], params.input.command).catch(() => false);
    if (approved) {
      try {
        const wrapped = wrapCommand(params.effectiveCommand, params.policy);
        await run.sink.dispose();
        const sink = new BashOutputSink(params.sinkDir);
        const r = await runBashCommand(wrapped, {
          cwd: params.cwd,
          timeout: params.timeout,
          detachReason: params.detachReason,
          ctx: params.ctx,
          shell: params.shellBin,
          shellArgs: params.shellArgs,
          onOutput: params.onOutput,
        });
        return { wrapped, sink, r };
      } finally {
        egress.releaseOnce();
      }
    }
  }
  return run;
}

async function retryAfterSandboxDenial(
  run: ForegroundRun,
  denial: StructuredDenial,
  denialKind: SandboxDenialKind,
  widenedPolicy: ResolvedSandbox,
  params: ForegroundRunParams,
  evaluate: NonNullable<ToolContext["evaluateSandboxEscalation"]>,
  proxyRefusedHosts: readonly string[],
): Promise<{
  run: ForegroundRun;
  escalatedRetried: boolean;
  escalationNote: string;
}> {
  const verdict = await evaluate({
    command: params.input.command,
    denialKind,
    outputEvidence: `${run.r.stdout}\n${run.r.stderr}`,
    ...(denial.target !== undefined ? { target: denial.target } : {}),
    ...(proxyRefusedHosts.length > 0 ? { hosts: [...proxyRefusedHosts] } : {}),
    ...(denial.networkWidening !== undefined ? { networkWidening: denial.networkWidening } : {}),
  }).catch(() => undefined);
  if (!verdict?.approved) {
    return { run, escalatedRetried: false, escalationNote: "" };
  }
  const wrapped = wrapCommand(params.effectiveCommand, widenedPolicy);
  await run.sink.dispose();
  const sink = new BashOutputSink(params.sinkDir);
  const escalationShell = hostEscalationShell(run.wrapped, widenedPolicy);
  const inputShell = params.input.shell?.trim();
  const shell = inputShell || escalationShell?.shell || params.shellBin;
  const shellArgs = inputShell ? defaultShellArgs() : (escalationShell?.shellArgs ?? params.shellArgs);
  const r = await runBashCommand(wrapped, {
    cwd: params.cwd,
    timeout: params.timeout,
    detachReason: params.detachReason,
    ctx: params.ctx,
    shell,
    shellArgs,
    onOutput: params.onOutput,
  });
  const escalationNote =
    `[sandbox escalation: jail opened ${denial.opened} ` +
    `for this one command — approved by ${verdict.source}${verdict.reason ? ` (${verdict.reason})` : ""}. ` +
    `First sandboxed attempt failed with a ${denialKind} denial; this output is the retry.]\n`;
  return { run: { wrapped, sink, r }, escalatedRetried: true, escalationNote };
}

function wslHostEscalationDenied(denial: StructuredDenial, source: string, reason?: string): ToolResult {
  return {
    content:
      `[sandbox] denied: ${denial.opened} cannot remain inside the WSL jail. ` +
      `Host escalation was not approved (${source}${reason ? `: ${reason}` : ""}). ` +
      `Use Linux-native tools inside the sandbox, or ask the user to allow host access.`,
    isError: true,
  };
}

async function adoptTimedOutBash(
  proc: NonNullable<BashRunResult["proc"]>,
  wrapped: WrappedCommand,
  input: BashInput,
  cwd: string,
  ctx: ToolContext,
  sink: BashOutputSink,
  waitedMs: number,
  escalated: boolean,
  reason: "timeout" | "yield",
): Promise<ToolResult> {
  const partial = await sink.readCaptured();
  await sink.dispose();
  const job = await adoptBackgroundJob({
    proc,
    command: wrapped.command,
    displayCommand: input.command,
    cwd,
    ownerSessionId: ctx.sessionId,
    sandboxed: wrapped.sandboxed,
    sandboxBackend: wrapped.backend,
    initialOutput: partial,
    signal: ctx.signal,
  });
  // A foreground timeout/yield adopted into a background job needs the polling
  // and stop controls on the next turn's wire.
  await ctx.activateDiscoveredTools?.(["bash_output", "bash_kill"]);
  const preview = elideBinaryLines(partial).trim();
  const recent = preview.slice(-4000);
  const head = recent.length > 0 ? `\nOutput so far${preview.length > recent.length ? ` (last ${recent.length} chars)` : ""}:\n${recent}` : "";
  const lead =
    reason === "yield"
      ? `still running after ${waitedMs}ms; continued as background job ${job.meta.id}`
      : `timed out after ${waitedMs}ms; continued as background job ${job.meta.id}`;
  return {
    content:
      lead +
      `${wrapped.sandboxed ? ` [sandboxed: ${wrapped.backend}]` : escalated ? ` [UNSANDBOXED — escalated]` : ""}.` +
      ` Poll with bash_output(job_id="${job.meta.id}") for output/completion;` +
      ` bash_kill to stop it.` +
      head,
    // Not isError: the command is still running — abandoning would waste that work.
    structuredContent: reason === "yield" ? { running: true, backgroundJobId: job.meta.id } : { timedOut: true, backgroundJobId: job.meta.id },
  };
}

type FinalizeBashParams = {
  r: BashRunResult;
  input: BashInput;
  ctx: ToolContext;
  wrapped: WrappedCommand;
  sink: BashOutputSink;
  escalated: boolean;
  escalatedRetried: boolean;
  windowsIsmNote: string;
  escalationNote: string;
  denialKind: SandboxDenialKind | undefined;
  widenedPolicy: ResolvedSandbox | undefined;
  policy: ResolvedSandbox;
};

async function finalizeForegroundBash(params: FinalizeBashParams): Promise<ToolResult> {
  const { r, input, ctx, wrapped, sink, escalated, escalatedRetried } = params;
  const { windowsIsmNote, escalationNote, denialKind, widenedPolicy, policy } = params;
  // Prefer the streamed disk log: the runner keeps only a bounded head/tail
  // in memory, while the sink holds the full captured prefix for retrieval.
  let captured = await sink.readCaptured();
  await sink.dispose();
  if (captured.length === 0) {
    captured =
      r.interleaved && r.interleaved.length > 0
        ? r.interleaved
        : r.stdout + (r.stderr.length > 0 ? `${r.stdout.length > 0 ? "\n" : ""}[stderr]\n${r.stderr}` : "");
  }
  let content = captured;
  content = elideBinaryLines(content);
  if (windowsIsmNote) {
    content = windowsIsmNote + content;
  }
  if (escalationNote) {
    content = escalationNote + content;
  }
  if (wrapped.warning) {
    content = `${wrapped.warning}\n${content}`;
  }
  const timedOut = r.reason === "timeout";
  // Numeric exit_code for machines; keep human [exit …] prefix for models.
  const exitCodeNum = typeof r.code === "number" ? r.code : timedOut ? 124 : r.signal ? 128 + (signalNumber(r.signal) ?? 0) : null;
  // Sandbox transparency: every result carries how it ran — users auditing
  // the detail view (and models reasoning about failures) can tell a jailed
  // run from an escalated host run without guessing. Key=value suffix on
  // the machine line keeps `exit_code: N` prefix/includes assertions valid.
  const sandboxTag = wrapped.sandboxed ? `sandbox:${wrapped.backend}` : escalated || escalatedRetried ? "sandbox:none(escalated)" : "sandbox:off";
  if (r.code !== 0 || timedOut) {
    content = `[exit ${r.code ?? (timedOut ? "timeout" : "?")}]\n${exitCodeNum !== null ? `exit_code: ${exitCodeNum} ${sandboxTag}\n` : `${sandboxTag}\n`}${content}`;
  } else if (exitCodeNum === 0) {
    content = `exit_code: 0 ${sandboxTag}\n${content}`;
  }
  // Tell the model how to recover, but only from a fence that is really up:
  // otherwise the failure is the command's own and the advice misleads.
  if (denialKind && widenedPolicy && !escalatedRetried) {
    content += `\n\n[sandbox] ${denialAdvice(denialKind, policy.writableRoots)}`;
  }
  const spilled = await spillHeadTail(ctx, content, `bash:${input.command.slice(0, 80)}`, {
    threshold: bashTool.spillThreshold ?? BASH_SPILL_THRESHOLD,
    head: BASH_INLINE_HEAD,
    tail: BASH_INLINE_TAIL,
  });
  content = spilled.content;
  const artifactRef = spilled.artifactRef;
  // Non-zero exit is data (grep/diff/test). isError only when the command did
  // not finish: hard kill/interrupt, or a timeout that could not be detached.
  // Soft abort stays non-error.
  const isError = timedOut || r.signal === "SIGINT" || r.signal === "SIGKILL";
  return {
    content,
    isError,
    artifactRef,
    structuredContent: {
      exitCode: r.code ?? null,
      signal: r.signal ?? null,
      timedOut,
    },
  };
}

export const bashTool: ToolDef<typeof schema> = {
  name: "bash",
  exposure: "direct",
  description:
    "Run a shell command for builds, tests, git, installs, and process control. Prefer read_file/grep/glob over shell " +
    "cat/head/tail/grep/rg/find, edit_file/apply_patch over sed/awk, and write_file over echo/heredoc. " +
    "Independent calls in one response run in parallel (file writes wait). Interactive: run_in_background + `tty:true`, then write_stdin. " +
    "Don't foreground-sleep to poll; use run_in_background. Foreground calls yield a background job id after `yield_time_ms` (default 10s); " +
    "timeout default 60s, max 10m; a still-running command continues as a background job (bash_output/bash_kill). " +
    "Keep noisy output small: use quiet/progress-suppressed flags or filter to key results, errors and the last few dozen lines " +
    "(preserve the true exit status when piping; save full logs in scratch_dir). Oversized output spills to an artifact. Scratch → scratch_dir.",
  inputSchema: schema,
  outputSchema: z
    .object({
      exitCode: z.number().nullable().optional(),
      signal: z.string().nullable().optional(),
      timedOut: z.boolean().optional(),
      running: z.boolean().optional(),
      backgroundJobId: z.string().optional(),
    })
    .strict(),
  permission: "execute",
  permissionDomain: { kind: "content" },
  replay: "never",
  spillThreshold: BASH_SPILL_THRESHOLD,
  // The foreground wait is input-bounded (default 60s, capped at 10m) and
  // a timeout adopts the process into a background job rather than hanging;
  // the margin covers spawn/teardown and adoption bookkeeping.
  timeoutMs: (input) => foregroundTimeoutMs(input.timeout) + 30_000,
  interrupt: { behavior: "cancel", termination: "terminating", graceMs: 5_000 },
  hasSideEffects: (input) => !isReadOnlyCommand(input.command),
  mayOverlap: (input) => isReadOnlyCommand(input.command),
  async execute(input, ctx) {
    if (!input.run_in_background) {
      const sleepBlock = detectBlockedSleepPattern(input.command);
      if (sleepBlock) {
        return {
          content:
            `Blocked: ${sleepBlock}. Run long waits in the background with ` +
            `run_in_background: true — poll via bash_output when needed. ` +
            `For deliberate pacing keep sleep under 2 seconds.`,
          isError: true,
        };
      }
    }
    const timeout = foregroundTimeoutMs(input.timeout);
    const yieldMs = foregroundYieldMs(input.yield_time_ms, timeout);
    const detachReason: "timeout" | "yield" = yieldMs < timeout ? "yield" : "timeout";
    const cwd = input.cwd ?? ctx.cwd;
    const basePolicy = refreshGitProtectedSubpaths(ctx.sandbox ?? resolveSandbox(undefined, cwd));
    // Per-command escalation: run THIS command without the OS jail. The
    // permission engine has already forced (and the user granted) an approval
    // prompt — or a matching session escalation Always grant covers this
    // pattern. Ephemeral: we only loosen the policy for this one wrap;
    // ctx.sandbox (the session policy) is untouched, so the next command is
    // sandboxed again. A read-only command under an open-read OS jail needs
    // no host access, so a stray escalate_sandbox flag is ignored and the
    // command runs inside the sandbox instead of prompting.
    const readOnlyEscalationExempt =
      input.escalate_sandbox === true &&
      basePolicy.mode !== "off" &&
      basePolicy.strictReadModel !== true &&
      isReadOnlyCommand(input.command) &&
      filesystemEnforced(detectSandboxBackend());
    let escalated = input.escalate_sandbox === true && !readOnlyEscalationExempt;
    let policy: ResolvedSandbox = escalated ? { ...basePolicy, mode: "off" as const } : basePolicy;
    let priorEscalationWrap: WrappedCommand | undefined;
    if (escalated && basePolicy.mode !== "off") {
      // Preserve the original sandbox-backend facts for the escalated command's
      // shell choice even though the one-command policy is now "off".
      priorEscalationWrap = { command: "", sandboxed: true, backend: detectSandboxBackend() };
    }
    // Configured shell setup runs inside the same sandbox wrapper as the
    // command itself; the display string stays the user's own command.
    const prefix = ctx.config?.shellCommandPrefix;
    const effectiveCommand = prefix?.trim() ? `${prefix}\n${input.command}` : input.command;
    let wrapped = wrapCommand(effectiveCommand, policy);

    // WSL interop launches a Windows .exe on the host outside the Linux
    // namespaces, so a "sandboxed" run would escape the jail. Send it through
    // the same failure-driven escalation matrix as an actual jail denial.
    let preEscalationNote = "";
    const wslExeDenial = !escalated && wrapped.sandboxed ? wslWindowsExecutableDenial(effectiveCommand, cwd, wrapped.backend) : undefined;
    if (wslExeDenial) {
      const evaluate = ctx.evaluateSandboxEscalation;
      if (!evaluate) {
        return wslHostEscalationDenied(wslExeDenial, "none", "no approval channel");
      }
      const verdict = await evaluate({
        command: input.command,
        denialKind: wslExeDenial.kind,
        outputEvidence:
          `${wslExeDenial.opened} is a Windows executable: WSL interop runs it on the Windows host outside the Linux ` +
          `mount/network namespaces, so the jail cannot confine it.`,
        ...(wslExeDenial.target !== undefined ? { target: wslExeDenial.target } : {}),
      }).catch(() => undefined);
      if (!verdict?.approved) {
        return wslHostEscalationDenied(wslExeDenial, verdict?.source ?? "none", verdict?.reason);
      }
      const widened = widenSandboxForDenial(policy, wslExeDenial.kind, wslExeDenial.target);
      if (!widened) {
        return wslHostEscalationDenied(wslExeDenial, verdict.source, "no wider policy available");
      }
      priorEscalationWrap = wrapped;
      policy = widened;
      wrapped = wrapCommand(effectiveCommand, policy);
      escalated = true;
      preEscalationNote =
        `[sandbox escalation: jail opened ${wslExeDenial.opened} ` +
        `for this one command — approved by ${verdict.source}${verdict.reason ? ` (${verdict.reason})` : ""}. ` +
        `This output is the native host run.]\n`;
    }

    const escalationShell = hostEscalationShell(priorEscalationWrap, policy);
    const inputShell = input.shell?.trim();
    const shellBin = inputShell || wrapped.shell || escalationShell?.shell || ctx.config?.shellPath?.trim() || defaultShell();
    const shellArgs =
      wrapped.shellArgs ?? (inputShell ? defaultShellArgs() : (escalationShell?.shellArgs ?? defaultShellArgs()));

    if (input.run_in_background) {
      return executeBackgroundBash(input, ctx, wrapped, shellBin, shellArgs, cwd, escalated);
    }

    // Foreground uses a dedicated child so a wall-clock timeout can adopt the
    // still-running process into bashJobs without blocking later calls.
    const preview = createForegroundPreview(ctx);
    const sinkDir = ctx.scratchDir ?? join(tmpdir(), "codepilot-bash-out");
    let sink = new BashOutputSink(sinkDir);
    const onOutput = (stream: "out" | "err", chunk: Buffer): void => {
      sink.push(stream, chunk);
      preview.onChunk(chunk);
    };
    const runParams: ForegroundRunParams = {
      input,
      ctx,
      effectiveCommand,
      policy,
      sinkDir,
      shellBin,
      shellArgs,
      cwd,
      timeout: yieldMs,
      detachReason,
      escalated,
      onOutput,
    };

    const refusalsBefore = new Set(ctx.networkEgress?.refusals() ?? []);
    let run: ForegroundRun = {
      wrapped,
      sink,
      r: await runBashCommand(wrapped, {
        cwd,
        timeout: yieldMs,
        detachReason,
        ctx,
        shell: shellBin,
        shellArgs,
        onOutput,
        policy,
        rawCommand: input.command,
        setupPrefix: prefix,
        allowPersistent: !escalated,
        mayOverlap: isReadOnlyCommand(input.command),
      }),
    };
    preview.finish();

    const freshRefusals = (ctx.networkEgress?.refusals() ?? []).filter((host) => !refusalsBefore.has(host));
    run = await retryNetworkEgress(run, freshRefusals, runParams);
    wrapped = run.wrapped;
    sink = run.sink;

    // Failure-driven sandbox escalation: when the jail caused the failure,
    // adjudicate a retry with only the missing capability widened. The
    // retry's result REPLACES the first run's, so timeout adoption and output
    // shaping below operate on it transparently.
    let escalationNote = preEscalationNote;
    let escalatedRetried = false;
    const detached = run.r.reason === "timeout" || run.r.reason === "yield";
    const denial =
      !detached && run.r.code !== 0 && wrapped.sandboxed && !escalated
        ? structuredSandboxDenial(input.command, cwd, basePolicy, freshRefusals, `${run.r.stdout}\n${run.r.stderr}`)
        : undefined;
    const denialKind = denial?.kind;
    const widenedPolicy = denial
      ? widenSandboxForDenial(basePolicy, denial.kind, denial.target, denial.networkWidening ? { networkWidening: denial.networkWidening } : undefined)
      : undefined;
    const evaluateEscalation = ctx.evaluateSandboxEscalation;
    if (denial && denialKind && widenedPolicy && evaluateEscalation) {
      const retried = await retryAfterSandboxDenial(run, denial, denialKind, widenedPolicy, runParams, evaluateEscalation, freshRefusals);
      run = retried.run;
      wrapped = run.wrapped;
      sink = run.sink;
      escalatedRetried = retried.escalatedRetried;
      if (retried.escalationNote) escalationNote = retried.escalationNote;
    }

    // Windows idioms failing inside the WSL Linux shell: teach the repair on
    // the first failure instead of leaving the model to rediscover POSIX
    // syntax by trial and error. Only the sandboxed Linux run carries the
    // hint — an escalated wsl-bwrap retry stays in WSL bash, so the same POSIX
    // syntax rules apply unless the model explicitly invoked a Windows .exe.
    let windowsIsmNote = "";
    const finalDetached = run.r.reason === "timeout" || run.r.reason === "yield";
    if (!finalDetached && run.r.code !== 0 && wrapped.sandboxed && wrapped.backend === "wsl-bwrap" && !escalated && !escalatedRetried) {
      const hint = windowsIsmInWslHint(input.command, `${run.r.stdout}\n${run.r.stderr}`);
      if (hint) windowsIsmNote = `${hint}\n`;
    }

    if (finalDetached && run.r.proc) {
      return adoptTimedOutBash(
        run.r.proc,
        wrapped,
        input,
        cwd,
        ctx,
        sink,
        yieldMs,
        escalated,
        run.r.reason === "yield" ? "yield" : "timeout",
      );
    }

    return finalizeForegroundBash({
      r: run.r,
      input,
      ctx,
      wrapped,
      sink,
      escalated,
      escalatedRetried,
      windowsIsmNote,
      escalationNote,
      denialKind,
      widenedPolicy,
      policy,
    });
  },
};

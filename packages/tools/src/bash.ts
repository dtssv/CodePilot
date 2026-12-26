// bash tool: run shell commands — foreground (with timeout, truncation and
// artifact spill) or background (detached job, polled via bash_output).
//
// Commands are wrapped in the OS sandbox (sandbox-exec / bwrap / wsl-bwrap)
// according to the session's sandbox policy; see ../sandbox.js. Dangerous
// commands are force-asked by the permission engine before reaching here.

import { z } from "zod";
import type { ToolDef } from "@codepilot/toolkernel/types.js";
import {
  wrapCommand,
  resolveSandbox,
  refreshGitProtectedSubpaths,
  looksLikeSandboxWriteDenial,
  looksLikeSandboxNetworkDenial,
  windowsIsmInWslHint,
  modelShellEnv,
  type ShellEnvOptions,
} from "@codepilot/sandbox/sandbox.js";
import { spillHeadTail } from "@codepilot/toolkernel/spill.js";
import { adoptBackgroundJob, spawnBackgroundJob } from "./bashJobs.js";
import type { ChildProcess } from "node:child_process";
import {
  createByteTail,
  defaultShell,
  defaultShellArgs,
  elideBinaryLines,
  runCommand,
  signalNumber,
} from "./bashProcess.js";

/** Foreground wait ceiling. A larger estimate is accepted and capped here so
 * the call still runs; the process continues in the background if it is still
 * going when the wait ends. */
const FOREGROUND_TIMEOUT_MAX_MS = 600_000;
const FOREGROUND_TIMEOUT_DEFAULT_MS = 60_000;

function foregroundTimeoutMs(requested: number | undefined): number {
  return Math.min(requested ?? FOREGROUND_TIMEOUT_DEFAULT_MS, FOREGROUND_TIMEOUT_MAX_MS);
}

const schema = z.object({
  command: z.string().describe("Shell command (login shell -c; default $SHELL or /bin/sh)."),
  timeout: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Foreground wait in ms (default 60_000, capped at 600_000). A larger value is " +
        "treated as 600_000. On timeout the process continues as a background job. " +
        "Ignored when run_in_background is true.",
    ),
  cwd: z.string().optional().describe("Override working directory."),
  shell: z
    .string()
    .optional()
    .describe("Override shell binary (default: $SHELL, else /bin/sh or COMSPEC)."),
  run_in_background: z
    .boolean()
    .optional()
    .describe(
      "Detach as a background job; returns job id. Poll `bash_output`, stop with `bash_kill`.",
    ),
  tty: z
    .boolean()
    .optional()
    .describe(
      "Background only. Allocate a PTY (default false). Set true for " +
        "interactive prompts; `write_stdin` becomes callable once the job starts.",
    ),
  escalate_sandbox: z
    .boolean()
    .optional()
    .describe(
      "LAST RESORT: run THIS ONE command without OS sandbox. The escalation is " +
        "adjudicated before execution — a session Always grant allows it, otherwise it " +
        "prompts a human where one is reachable and is denied where none is. Prefer " +
        "running sandboxed first: the system automatically offers a widened retry when " +
        "the jail genuinely blocks the command, and that failure evidence makes " +
        "approval far more likely than a bare preemptive request. When escalation is " +
        "denied, retry the same command without this flag to run it inside the sandbox. " +
        "Pair with `justification`; does not change session policy.",
    ),
  justification: z
    .string()
    .optional()
    .describe("Required with `escalate_sandbox`: one sentence why this command needs host access."),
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
  const segments = trimmed.split(/\s*(?:&&|\|\||;|\n)\s*/).map((s) => s.trim()).filter(Boolean);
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

/** Live-preview budget: merged-output tail bytes kept for streaming. Small on
 * purpose — the preview is a progress glance; the tool_result (with artifact
 * spill) is the authoritative output. */
const PREVIEW_CAP = 4096;

/** Minimum interval between live-preview emissions (throttle pattern:
 * output bursts coalesce into one emission per window). */
const PREVIEW_THROTTLE_MS = 100;

export const bashTool: ToolDef<typeof schema> = {
  name: "bash",
  exposure: "direct",
  description:
    "Run a shell command for builds, tests, git, installs, and process control. " +
    "For reading and searching files prefer read_file, grep and glob over shell " +
    "cat/head/tail or grep/rg/find/fd. Prefer edit_file/apply_patch over " +
    "sed/awk and write_file over echo>/heredoc. Independent bash calls in one " +
    "response run together and cannot depend on each other; file writes still wait. " +
    "Interactive → run_in_background + `tty: true`, then " +
    "write_stdin. Do not foreground-`sleep` ≥2s to poll — use run_in_background " +
    "instead. Default timeout 60s; foreground wait is capped at 10m, and a larger " +
    "timeout is treated as 10m. On timeout continues as a background job " +
    "(bash_output / bash_kill). Avoid piping test/build commands through `| tail` or `| head` " +
    "(hides non-zero exit codes; output truncation and artifact spill are automatic). " +
    "Large output → artifact. Scratch → scratch_dir.",
  inputSchema: schema,
  outputSchema: z
    .object({
      exitCode: z.number().nullable().optional(),
      signal: z.string().nullable().optional(),
      timedOut: z.boolean().optional(),
      backgroundJobId: z.string().optional(),
    })
    .strict(),
  permission: "execute",
  permissionDomain: { kind: "content" },
  replay: "never",
  // The foreground wait is input-bounded (default 60s, capped at 10m) and
  // a timeout adopts the process into a background job rather than hanging;
  // the margin covers spawn/teardown and adoption bookkeeping.
  timeoutMs: (input) => foregroundTimeoutMs(input.timeout) + 30_000,
  interrupt: { behavior: "cancel", termination: "terminating", graceMs: 5_000 },
  // Each call is its own process, so independent bash calls in one response overlap.
  concurrencySafe: () => true,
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
    const cwd = input.cwd ?? ctx.cwd;
    const basePolicy = refreshGitProtectedSubpaths(ctx.sandbox ?? resolveSandbox(undefined, cwd));
    // Per-command escalation: run THIS command without the OS jail. The
    // permission engine has already forced (and the user granted) an approval
    // prompt — or a matching session escalation Always grant covers this
    // pattern. Ephemeral: we only loosen the policy for this one wrap;
    // ctx.sandbox (the session policy) is untouched, so the next command is
    // sandboxed again.
    const escalated = input.escalate_sandbox === true;
    const policy = escalated ? { ...basePolicy, mode: "off" as const } : basePolicy;
    // Configured shell setup runs inside the same sandbox wrapper as the
    // command itself; the display string stays the user's own command.
    const prefix = ctx.config?.shellCommandPrefix;
    const effectiveCommand = prefix?.trim() ? `${prefix}\n${input.command}` : input.command;
    let wrapped = wrapCommand(effectiveCommand, policy);

    const shellBin =
      input.shell?.trim() || wrapped.shell || ctx.config?.shellPath?.trim() || defaultShell();
    const shellArgs = wrapped.shellArgs ?? defaultShellArgs();

    if (input.run_in_background) {
      const job = await spawnBackgroundJob({
        command: wrapped.command,
        displayCommand: input.command,
        cwd,
        ownerSessionId: ctx.sessionId,
        shell: shellBin,
        shellArgs,
        sandboxed: wrapped.sandboxed,
        sandboxBackend: wrapped.backend,
        shellEnv: ctx.config?.shellEnv,
        // tty defaults false; opt in for interactive write_stdin.
        tty: input.tty === true,
      });
      // Interactive jobs are the only ones that need stdin, so the tool joins
      // the wire here instead of costing every session its schema.
      if (input.tty === true) await ctx.activateDiscoveredTools?.(["write_stdin"]);
      const ptyNote =
        input.tty === true && !job.pty
          ? "\n[pty unavailable — pipe mode]"
          : "";
      return {
        content:
          `started background job ${job.meta.id} (pid ${job.meta.pid ?? "?"})` +
          `${wrapped.sandboxed ? ` [sandboxed: ${wrapped.backend}]` : escalated ? ` [UNSANDBOXED — escalated]` : ""}` +
          `${ptyNote}\n` +
          `Use bash_output(job_id="${job.meta.id}") to read output, ${input.tty === true ? "write_stdin to send input, " : ""}bash_kill to stop it.`,
        structuredContent: { backgroundJobId: job.meta.id },
      };
    }

    // Foreground uses a dedicated child so a wall-clock timeout can adopt the
    // still-running process into bashJobs (the session persistent shell cannot
    // detach one in-flight command without blocking later calls).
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
    const onOutput = preview
      ? (stream: "out" | "err", chunk: Buffer): void => {
          previewBytes += chunk.length;
          preview.push(chunk);
          // Saturating check — the byte tail caps its memory, overflow only
          // flags that the preview shows the END of a larger stream.
          if (previewBytes > PREVIEW_CAP) previewOverflow = true;
          void stream;
          schedulePreview();
        }
      : undefined;

    let r = await runCommand(wrapped.command, {
      cwd,
      timeout,
      signal: ctx.signal,
      shell: shellBin,
      shellArgs,
      shellEnv: ctx.config?.shellEnv,
      onTimeout: "detach",
      onOutput,
    });
    if (previewTimer) {
      clearTimeout(previewTimer);
      previewTimer = undefined;
    }
    // Final flush: output produced inside the last
    // throttle window would otherwise never preview — a real loss for fast
    // commands, and the "tail shows the END" contract depends on it. The
    // tool_result still supersedes in the UI a frame later.
    if (previewDirty) emitPreview();

    // Failure-driven sandbox escalation: the command completed
    // but failed with a jail-denial signature. Adjudicate a jail-widened retry
    // through the permission matrix (escalation rules → yolo → classifier →
    // human) instead of leaving the model to rediscover `escalate_sandbox`.
    // Network denials widen ONLY the network dimension — file-system fences
    // stay enforced; write/other denials drop the jail for this one command.
    // The retry's result REPLACES the first run's, so timeout adoption and
    // output shaping below operate on it transparently.
    let escalationNote = "";
    let escalatedRetried = false;
    if (
      r.reason !== "timeout" &&
      r.code !== 0 &&
      policy.mode !== "off" &&
      wrapped.sandboxed &&
      !escalated &&
      ctx.evaluateSandboxEscalation
    ) {
      const rawOut = `${r.stdout}
${r.stderr}`;
      const denialKind = looksLikeSandboxNetworkDenial(rawOut)
        ? ("network" as const)
        : looksLikeSandboxWriteDenial(rawOut)
          ? ("write" as const)
          : undefined;
      if (denialKind) {
        const verdict = await ctx.evaluateSandboxEscalation({
          command: input.command,
          denialKind,
          outputEvidence: rawOut,
        }).catch(() => undefined);
        if (verdict?.approved) {
          const widenedPolicy =
            denialKind === "network"
              ? {
                  ...basePolicy,
                  network: true,
                  networkPolicy: { ...basePolicy.networkPolicy, mode: "full" as const },
                }
              : { ...basePolicy, mode: "off" as const };
          const retryWrapped = wrapCommand(effectiveCommand, widenedPolicy);
          const rr = await runCommand(retryWrapped.command, {
            cwd,
            timeout,
            signal: ctx.signal,
            shell: shellBin,
            shellArgs: retryWrapped.shellArgs ?? shellArgs,
            shellEnv: ctx.config?.shellEnv,
            onTimeout: "detach",
            onOutput,
          });
          r = rr;
          wrapped = retryWrapped;
          escalatedRetried = true;
          escalationNote =
            `[sandbox escalation: jail ${denialKind === "network" ? "network widened to full" : "dropped"} ` +
            `for this one command — approved by ${verdict.source}${verdict.reason ? ` (${verdict.reason})` : ""}. ` +
            `First sandboxed attempt failed with a ${denialKind} denial; this output is the retry.]\n`;
        }
      }
    }

    // Windows idioms failing inside the WSL Linux shell: teach the repair on
    // the first failure instead of leaving the model to rediscover POSIX
    // syntax by trial and error. Only the sandboxed Linux run carries the
    // hint — once the command escalated, it executes in native cmd.exe where
    // the same idioms are correct.
    let windowsIsmNote = "";
    if (
      r.reason !== "timeout" &&
      r.code !== 0 &&
      wrapped.sandboxed &&
      wrapped.backend === "wsl-bwrap" &&
      !escalated &&
      !escalatedRetried
    ) {
      const hint = windowsIsmInWslHint(input.command, `${r.stdout}\n${r.stderr}`);
      if (hint) windowsIsmNote = `${hint}\n`;
    }

    if (r.reason === "timeout" && r.proc) {
      const partial = [r.stdout, r.stderr].filter((s) => s.length > 0).join("\n");
      const job = await adoptBackgroundJob({
        proc: r.proc,
        command: wrapped.command,
        displayCommand: input.command,
        cwd,
        ownerSessionId: ctx.sessionId,
        sandboxed: wrapped.sandboxed,
        sandboxBackend: wrapped.backend,
        initialOutput: partial,
      });
      const preview = elideBinaryLines(partial).trim();
      const head = preview.length > 0 ? `\nOutput so far:\n${preview.slice(0, 4000)}` : "";
      return {
        content:
          `timed out after ${timeout}ms; continued as background job ${job.meta.id}` +
          `${wrapped.sandboxed ? ` [sandboxed: ${wrapped.backend}]` : escalated ? ` [UNSANDBOXED — escalated]` : ""}.` +
          ` Poll with bash_output(job_id="${job.meta.id}") for output/completion;` +
          ` bash_kill to stop it.` +
          head,
        // Not isError: the command is still running — abandoning would waste that work.
        structuredContent: { timedOut: true, backgroundJobId: job.meta.id },
      };
    }

    // Prefer chronologically interleaved stdout/stderr when the runner recorded
    // chunk order; fall back to stdout-then-stderr for older result shapes.
    let content =
      r.interleaved && r.interleaved.length > 0
        ? r.interleaved
        : r.stdout +
          (r.stderr.length > 0
            ? (r.stdout.length > 0 ? "\n" : "") + `[stderr]\n${r.stderr}`
            : "");
    content = elideBinaryLines(content);
    if (windowsIsmNote) {
      content = windowsIsmNote + content;
    }
    if (escalationNote) {
      content = escalationNote + content;
    }
    if (wrapped.warning) {
      content = wrapped.warning + "\n" + content;
    }
    const timedOut = r.reason === "timeout";
    // Numeric exit_code for machines; keep human [exit …] prefix for models.
    const exitCodeNum =
      typeof r.code === "number"
        ? r.code
        : timedOut
          ? 124
          : r.signal
            ? 128 + (signalNumber(r.signal) ?? 0)
            : null;
    // Sandbox transparency: every result carries how it ran — users auditing
    // the detail view (and models reasoning about failures) can tell a jailed
    // run from an escalated host run without guessing. Key=value suffix on
    // the machine line keeps `exit_code: N` prefix/includes assertions valid.
    const sandboxTag = wrapped.sandboxed
      ? `sandbox:${wrapped.backend}`
      : escalated || escalatedRetried
        ? "sandbox:none(escalated)"
        : "sandbox:off";
    if (r.code !== 0 || timedOut) {
      content =
        `[exit ${r.code ?? (timedOut ? "timeout" : "?")}]\n` +
        (exitCodeNum !== null ? `exit_code: ${exitCodeNum} ${sandboxTag}\n` : `${sandboxTag}\n`) +
        content;
    } else if (exitCodeNum === 0) {
      content = `exit_code: 0 ${sandboxTag}\n${content}`;
    }
    // Mechanistic: if the OS jail blocked this command, tell the model how to
    // recover — expand roots for a write, or escalate for a network/other
    // denial. Only when the command ran sandboxed AND was not already an
    // escalation (otherwise the advice is stale). We do not guess paths from
    // the command text.
    if (policy.mode !== "off" && wrapped.sandboxed && !escalated && !escalatedRetried && r.code !== 0) {
      if (looksLikeSandboxWriteDenial(content)) {
        content +=
          `\n\n[sandbox] Write blocked by the OS jail (writable roots: ` +
          `${policy.writableRoots.join(", ")}). ` +
          `To work outside them: write via write_file/edit_file so the user can ` +
          `"Allow folder", or ask the user to add the directory to ` +
          `sandbox.writablePaths / approve a delivery-root expand. If a shell ` +
          `command genuinely needs host access, retry it with ` +
          `\`escalate_sandbox: true\` + a \`justification\` (runs that one command ` +
          `outside the sandbox after a user prompt).`;
      } else if (looksLikeSandboxNetworkDenial(content)) {
        content +=
          `\n\n[sandbox] This looks like a network failure caused by the OS jail ` +
          `(the sandbox restricts network egress). If this command legitimately ` +
          `needs the network, retry it with \`escalate_sandbox: true\` and a ` +
          `\`justification\` — that runs this one command outside the sandbox ` +
          `after a user approval prompt. Do not disable the sandbox for the whole ` +
          `session.`;
      }
    }
    const spilled = await spillHeadTail(
      ctx,
      content,
      `bash:${input.command.slice(0, 80)}`,
      bashTool.spillThreshold !== undefined
        ? { threshold: bashTool.spillThreshold }
        : {},
    );
    content = spilled.content;
    const artifactRef = spilled.artifactRef;
    // Non-zero exit is data (grep/diff/test). isError only when the command did
    // not finish: hard kill/interrupt, or a timeout that could not be detached.
    // Soft abort stays non-error.
    const isError =
      timedOut || r.signal === "SIGINT" || r.signal === "SIGKILL";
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
  },
};

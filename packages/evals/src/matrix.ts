/**
 * Real-model eval matrix: every task × variant × repetition, scored with
 * pass@k, tokens and cost. Repetition order alternates to reduce order bias.
 *
 * A variant is anything that builds a HostRunner — typically the live session
 * runner with a config override, so heuristics (degeneration guard, doom loop,
 * convergence cap) can be switched off one at a time and compared against the
 * baseline. Arms that error out (runner threw) are counted separately and
 * never scored as failures; any errored arm marks the cell as blocked.
 */
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defaultStepPolicies, type CodepilotConfig, type StepPolicy } from "@codepilot/core";
import { runEvalCase } from "./harness.js";
import type { EvalTask } from "./plan.js";
import { nonProviderTraffic, withHttpRecorder, type RecordReplayMode, type ReplayFault } from "./recorder.js";
import { createLiveSessionHostRunner, type LiveSessionRunnerOptions } from "./runners/sessionHost.js";
import type { HostRunner } from "./runners/types.js";
import type { EvalUsage, TranscriptEvent } from "./types.js";

export interface EvalVariant {
  id: string;
  description?: string;
  createRunner(): HostRunner | Promise<HostRunner>;
}

export interface MatrixArm {
  taskId: string;
  variantId: string;
  /** 1-based repetition number. */
  repetition: number;
}

export type ArmOutcome = "passed" | "failed" | "errored";

export interface MatrixRunRecord extends MatrixArm {
  outcome: ArmOutcome;
  assertionErrors: string[];
  error?: string;
  usage?: EvalUsage;
  durationMs: number;
  transcript?: TranscriptEvent[];
  cassettePath?: string;
}

export interface CellSummary {
  taskId: string;
  variantId: string;
  runs: number;
  passes: number;
  errored: number;
  /** pass@k per requested k over scored (non-errored) runs; null when runs < k. */
  passAtK: Record<string, number | null>;
  /** Some runs passed and some failed. One repetition cannot show this. */
  flaky: boolean;
  /** At least one arm errored: the cell's numbers are not comparable. */
  blocked: boolean;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** Sum over runs; null when any scored run has no cost. */
  costUsd: number | null;
  meanDurationMs: number;
}

export interface VariantSummary {
  variantId: string;
  runs: number;
  errored: number;
  passRate: number | null;
  /** Mean of per-task pass@k over tasks with enough runs; null if none. */
  passAtK: Record<string, number | null>;
  costUsd: number | null;
  tokens: { input: number; output: number };
  flakyTasks: string[];
  blockedTasks: string[];
}

export interface MatrixReport {
  generatedAt: string;
  repetitions: number;
  ks: number[];
  cells: CellSummary[];
  variants: VariantSummary[];
  records: MatrixRunRecord[];
}

export interface RunMatrixOptions {
  tasks: readonly EvalTask[];
  variants: readonly EvalVariant[];
  /** Runs per (task, variant). Design §5 asks for ≥5 when comparing. */
  repetitions: number;
  /** k values for pass@k (default [1, repetitions]). */
  ks?: number[];
  /** When set, each arm runs under an HTTP recorder at
   * `<cassetteDir>/<variant>/<task>/rep-<n>.json`. */
  cassetteDir?: string;
  /** Recorder mode for every arm (default `auto`). */
  recordMode?: RecordReplayMode;
  /** Only matching requests go through the cassette (e.g. the LLM gateway host);
   * everything else passes through. Default: all requests. */
  recordInclude?: (url: URL) => boolean;
  /** Replay-time faults for an arm, keyed by request index. */
  faultsFor?: (arm: MatrixArm) => Readonly<Record<number, ReplayFault>> | undefined;
  workspaceParent?: string;
  /** Keep each arm's transcript in the report (default true). */
  keepTranscripts?: boolean;
  onArm?: (record: MatrixRunRecord) => void;
}

/**
 * Expand every arm. Within a repetition the variant order alternates (even
 * repetitions run variants in reverse) so a drifting gateway does not always
 * hit the same variant first.
 */
export function planMatrix(
  tasks: readonly EvalTask[],
  variants: readonly EvalVariant[],
  repetitions: number,
): MatrixArm[] {
  const arms: MatrixArm[] = [];
  for (let rep = 1; rep <= repetitions; rep++) {
    const order = rep % 2 === 1 ? variants : [...variants].reverse();
    for (const task of tasks) {
      for (const v of order) arms.push({ taskId: task.id, variantId: v.id, repetition: rep });
    }
  }
  return arms;
}

/**
 * Unbiased pass@k estimator (Chen et al. 2021): 1 − C(n−c, k) / C(n, k), the
 * probability that at least one of k samples drawn from the n runs passed.
 * Returns null when there are fewer than k runs.
 */
export function passAtK(n: number, c: number, k: number): number | null {
  if (!Number.isInteger(n) || !Number.isInteger(c) || !Number.isInteger(k) || k < 1 || c < 0 || c > n) {
    throw new RangeError(`invalid pass@k arguments n=${n} c=${c} k=${k}`);
  }
  if (n < k) return null;
  if (n - c < k) return 1;
  let prod = 1;
  for (let i = n - c + 1; i <= n; i++) prod *= 1 - k / i;
  return 1 - prod;
}

function sum(xs: readonly number[]): number {
  return xs.reduce((s, x) => s + x, 0);
}

export function summarizeMatrix(
  records: readonly MatrixRunRecord[],
  ks: readonly number[],
  repetitions: number,
): MatrixReport {
  const cellKey = (r: MatrixArm) => JSON.stringify([r.variantId, r.taskId]);
  const groups = new Map<string, MatrixRunRecord[]>();
  for (const r of records) {
    const list = groups.get(cellKey(r)) ?? [];
    list.push(r);
    groups.set(cellKey(r), list);
  }
  const cells: CellSummary[] = [];
  for (const list of groups.values()) {
    const scored = list.filter((r) => r.outcome !== "errored");
    const passes = scored.filter((r) => r.outcome === "passed").length;
    const passAt: Record<string, number | null> = {};
    for (const k of ks) passAt[String(k)] = passAtK(scored.length, passes, k);
    const costs = scored.map((r) => r.usage?.costUsd);
    cells.push({
      taskId: list[0]!.taskId,
      variantId: list[0]!.variantId,
      runs: scored.length,
      passes,
      errored: list.length - scored.length,
      passAtK: passAt,
      flaky: passes > 0 && passes < scored.length,
      blocked: list.length !== scored.length,
      tokens: {
        input: sum(scored.map((r) => r.usage?.inputTokens ?? 0)),
        output: sum(scored.map((r) => r.usage?.outputTokens ?? 0)),
        cacheRead: sum(scored.map((r) => r.usage?.cacheReadTokens ?? 0)),
        cacheWrite: sum(scored.map((r) => r.usage?.cacheWriteTokens ?? 0)),
      },
      costUsd:
        scored.length > 0 && costs.every((c) => typeof c === "number") ? sum(costs as number[]) : null,
      meanDurationMs: scored.length > 0 ? sum(scored.map((r) => r.durationMs)) / scored.length : 0,
    });
  }
  const variantIds = [...new Set(records.map((r) => r.variantId))];
  const variants: VariantSummary[] = variantIds.map((variantId) => {
    const vc = cells.filter((c) => c.variantId === variantId);
    const runs = sum(vc.map((c) => c.runs));
    const passAt: Record<string, number | null> = {};
    for (const k of ks) {
      const vals = vc.map((c) => c.passAtK[String(k)]).filter((v): v is number => typeof v === "number");
      passAt[String(k)] = vals.length > 0 ? sum(vals) / vals.length : null;
    }
    return {
      variantId,
      runs,
      errored: sum(vc.map((c) => c.errored)),
      passRate: runs > 0 ? sum(vc.map((c) => c.passes)) / runs : null,
      passAtK: passAt,
      costUsd: vc.length > 0 && vc.every((c) => c.costUsd !== null) ? sum(vc.map((c) => c.costUsd ?? 0)) : null,
      tokens: { input: sum(vc.map((c) => c.tokens.input)), output: sum(vc.map((c) => c.tokens.output)) },
      flakyTasks: vc.filter((c) => c.flaky).map((c) => c.taskId),
      blockedTasks: vc.filter((c) => c.blocked).map((c) => c.taskId),
    };
  });
  return {
    generatedAt: new Date().toISOString(),
    repetitions,
    ks: [...ks],
    cells,
    variants,
    records: [...records],
  };
}

const slug = (s: string) => s.replace(/[^a-zA-Z0-9._-]+/g, "-");

export function cassettePathFor(dir: string, arm: MatrixArm): string {
  return path.join(dir, slug(arm.variantId), slug(arm.taskId), `rep-${arm.repetition}.json`);
}

/** Run every arm sequentially (the HTTP recorder patches a process global). */
export async function runMatrix(opts: RunMatrixOptions): Promise<MatrixReport> {
  if (!Number.isInteger(opts.repetitions) || opts.repetitions < 1) {
    throw new RangeError("repetitions must be a positive integer");
  }
  const ks = opts.ks ?? [...new Set([1, opts.repetitions])];
  const tasks = new Map(opts.tasks.map((t) => [t.id, t] as const));
  const variants = new Map(opts.variants.map((v) => [v.id, v] as const));
  const runners = new Map<string, HostRunner>();
  const parent = opts.workspaceParent ?? path.join(os.tmpdir(), "codepilot-evals");
  const records: MatrixRunRecord[] = [];

  for (const arm of planMatrix(opts.tasks, opts.variants, opts.repetitions)) {
    const task = tasks.get(arm.taskId)!;
    const variant = variants.get(arm.variantId)!;
    const started = Date.now();
    const cassettePath = opts.cassetteDir ? cassettePathFor(opts.cassetteDir, arm) : undefined;
    let record: MatrixRunRecord;
    try {
      let runner = runners.get(variant.id);
      if (!runner) {
        runner = await variant.createRunner();
        runners.set(variant.id, runner);
      }
      const run = () => runEvalCase(task, runner!, { workspaceParent: parent, writeReport: false });
      const faults = opts.faultsFor?.(arm);
      const res = cassettePath
        ? await withHttpRecorder(
            {
              cassettePath,
              mode: opts.recordMode ?? "auto",
              ...(faults ? { faults } : {}),
              include: opts.recordInclude ?? nonProviderTraffic,
            },
            run,
          )
        : await run();
      record = {
        ...arm,
        outcome: res.passed ? "passed" : "failed",
        assertionErrors: res.assertionErrors,
        usage: res.usage,
        durationMs: res.usage.durationMs ?? Date.now() - started,
        ...(opts.keepTranscripts === false ? {} : { transcript: res.transcript }),
        ...(cassettePath ? { cassettePath } : {}),
      };
    } catch (err) {
      record = {
        ...arm,
        outcome: "errored",
        assertionErrors: [],
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - started,
        ...(cassettePath ? { cassettePath } : {}),
      };
    }
    records.push(record);
    opts.onArm?.(record);
  }
  return summarizeMatrix(records, ks, opts.repetitions);
}

const pct = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
const usd = (v: number | null) => (v === null ? "unavailable" : `$${v.toFixed(4)}`);

export function formatMatrixReport(report: MatrixReport): string {
  const lines: string[] = [];
  lines.push(`# Eval matrix (${report.repetitions} repetitions, ${report.generatedAt})`, "");
  const kCols = report.ks.map((k) => `pass@${k}`);
  lines.push(`| variant | runs | errored | pass rate | ${kCols.join(" | ")} | tokens in/out | cost | flaky | blocked |`);
  lines.push(`|---|---|---|---|${kCols.map(() => "---").join("|")}|---|---|---|---|`);
  for (const v of report.variants) {
    lines.push(
      `| ${v.variantId} | ${v.runs} | ${v.errored} | ${pct(v.passRate)} | ` +
        `${report.ks.map((k) => pct(v.passAtK[String(k)] ?? null)).join(" | ")} | ` +
        `${v.tokens.input}/${v.tokens.output} | ${usd(v.costUsd)} | ${v.flakyTasks.join(", ") || "-"} | ` +
        `${v.blockedTasks.join(", ") || "-"} |`,
    );
  }
  if (report.repetitions < 2) lines.push("", "Note: one repetition cannot establish stability.");
  return lines.join("\n") + "\n";
}

/** Write `report.json` + `report.md` under `<rootDir>/matrix-<stamp>/`. */
export async function writeMatrixReport(report: MatrixReport, rootDir: string): Promise<string> {
  const dir = path.join(rootDir, `matrix-${report.generatedAt.replace(/[:.]/g, "-")}`);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "report.json"), JSON.stringify(report, null, 2), "utf8");
  await writeFile(path.join(dir, "report.md"), formatMatrixReport(report), "utf8");
  return dir;
}

/**
 * Baseline plus one variant per CodePilot-specific heuristic switched off
 * (target design §5: keep only what measurably helps). Each runs the live
 * session runner with the override merged into `base.config`.
 */
export function heuristicAblationVariants(base: LiveSessionRunnerOptions = {}): EvalVariant[] {
  const make = (id: string, description: string, override: CodepilotConfig): EvalVariant => ({
    id,
    description,
    createRunner: () =>
      createLiveSessionHostRunner({ ...base, config: { ...base.config, ...override } }),
  });
  const makePolicy = (id: string, description: string, policies: readonly StepPolicy[]): EvalVariant => ({
    id,
    description,
    createRunner: () => createLiveSessionHostRunner({ ...base, policies }),
  });
  return [
    make("baseline", "all heuristics on (defaults)", {}),
    makePolicy(
      "no-progress-policy",
      "no-progress stall policy off (exact kernel ablation)",
      defaultStepPolicies.filter((p) => p.name !== "noProgress"),
    ),
    make("no-degeneration", "live text-degeneration guard off", { degeneration: { enabled: false } }),
    make("no-convergence-cap", "soft convergence ceiling off", { convergenceCap: 0 }),
    make("doomloop-warn-only", "doom-loop guard warns but never refuses", {
      doomLoop: { refuseAt: 0, seqRefuse: false },
    }),
  ];
}

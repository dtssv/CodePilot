import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { EvalRunResult } from "./harness.js";

const DEFAULT_EVAL_DIR = path.join(process.cwd(), ".eval");

export interface EvalReportOptions {
  /** Directory root for eval artifacts (default: package cwd `.eval/`). */
  rootDir?: string;
  /** When false, skip writing files (useful in fast unit checks). */
  persist?: boolean;
}

function slugify(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]+/g, "-");
}

/**
 * Persist transcript and token usage for one harness run under `.eval/<taskId>/`.
 */
export async function writeEvalReport(
  result: EvalRunResult,
  options: EvalReportOptions = {},
): Promise<string | null> {
  const persist = options.persist ?? true;
  if (!persist) return null;

  const root = options.rootDir ?? DEFAULT_EVAL_DIR;
  const runDir = path.join(root, slugify(result.taskId));
  await mkdir(runDir, { recursive: true });

  const transcriptPath = path.join(runDir, "transcript.json");
  const usagePath = path.join(runDir, "usage.json");
  const metaPath = path.join(runDir, "meta.json");

  await writeFile(transcriptPath, JSON.stringify(result.transcript, null, 2), "utf8");
  await writeFile(
    usagePath,
    JSON.stringify(result.usage ?? { inputTokens: 0, outputTokens: 0 }, null, 2),
    "utf8",
  );
  await writeFile(
    metaPath,
    JSON.stringify(
      {
        taskId: result.taskId,
        workspaceDir: result.workspaceDir,
        runner: result.runnerKind,
        finishedAt: new Date().toISOString(),
        passed: result.passed,
      },
      null,
      2,
    ),
    "utf8",
  );

  return runDir;
}
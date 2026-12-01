import { mkdir, mkdtemp, writeFile, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { EvalTask } from "./plan.js";
import { writeEvalReport } from "./report.js";
import type { HostRunner } from "./runners/types.js";
import type { EvalUsage, TranscriptEvent } from "./types.js";

export type { EvalUsage, TranscriptEvent, TranscriptRole } from "./types.js";

export interface EvalRunResult {
  taskId: string;
  workspaceDir: string;
  transcript: TranscriptEvent[];
  usage: EvalUsage;
  runnerKind: string;
  passed: boolean;
  assertionErrors: string[];
}

export interface RunEvalCaseOptions {
  workspaceParent?: string;
  writeReport?: boolean;
  reportRoot?: string;
}

function serializeTranscript(events: TranscriptEvent[]): string {
  return events
    .map((e) => [e.role, e.toolName, e.content, e.toolResult, e.error].filter(Boolean).join(" "))
    .join("\n")
    .toLowerCase();
}

/**
 * Apply fixture files for a task into a fresh temp directory under the OS tmpdir.
 */
export async function materializeFixtures(task: EvalTask, parentDir: string): Promise<string> {
  const workspaceDir = await mkWorkspaceDir(parentDir, task.id);
  for (const file of task.fixtures) {
    const dest = path.join(workspaceDir, file.path);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, file.content, "utf8");
  }
  return workspaceDir;
}

async function mkWorkspaceDir(parentDir: string, taskId: string): Promise<string> {
  const base = path.join(parentDir, `codepilot-eval-${taskId}-`);
  return await mkdtemp(base);
}

/**
 * Assert transcript and workspace state against the task's `assertions` block.
 */
export async function assertEvalTask(
  task: EvalTask,
  workspaceDir: string,
  transcript: TranscriptEvent[],
): Promise<string[]> {
  const errors: string[] = [];
  const blob = serializeTranscript(transcript);
  const toolNames = transcript.filter((e) => e.toolName).map((e) => e.toolName as string);

  for (const spec of task.assertions.toolsUsed ?? []) {
    if (!toolNames.includes(spec.name)) {
      errors.push(`expected tool ${spec.name} in transcript, saw: ${toolNames.join(", ") || "(none)"}`);
    }
  }

  for (const needle of task.assertions.transcriptIncludes ?? []) {
    if (!blob.includes(needle.toLowerCase())) {
      errors.push(`transcript missing required substring: ${needle}`);
    }
  }

  if (task.assertions.expectPermissionDenied) {
    const denied =
      blob.includes("denied") ||
      blob.includes("permission") ||
      transcript.some((e) => (e.error ?? "").toLowerCase().includes("deny"));
    if (!denied) {
      errors.push("expected a permission denial signal in the transcript");
    }
  }

  if (task.assertions.expectCompaction) {
    const compacted =
      blob.includes("compaction") ||
      blob.includes("compact") ||
      transcript.some((e) => (e.toolName ?? "").includes("compact"));
    if (!compacted) {
      errors.push("expected compaction to be reflected in the transcript");
    }
  }

  for (const check of task.assertions.workspaceFileIncludes ?? []) {
    const filePath = path.join(workspaceDir, check.path);
    let text: string;
    try {
      text = await readFile(filePath, "utf8");
    } catch {
      errors.push(`workspace file missing: ${check.path}`);
      continue;
    }
    if (!text.includes(check.includes)) {
      errors.push(`workspace file ${check.path} missing expected content: ${check.includes}`);
    }
  }

  return errors;
}

/**
 * Run a single eval case: fixtures → runner → assertions → optional `.eval/` report.
 */
export async function runEvalCase(
  task: EvalTask,
  runner: HostRunner,
  options: RunEvalCaseOptions = {},
): Promise<EvalRunResult> {
  const parent = options.workspaceParent ?? path.join(os.tmpdir(), "codepilot-evals");
  await mkdir(parent, { recursive: true });
  const workspaceDir = await materializeFixtures(task, parent);

  const partial = await runner.run(task, workspaceDir);
  const assertionErrors = await assertEvalTask(task, workspaceDir, partial.transcript);
  const passed = assertionErrors.length === 0;

  const result: EvalRunResult = {
    taskId: task.id,
    workspaceDir,
    transcript: partial.transcript,
    usage: partial.usage,
    runnerKind: runner.kind,
    passed,
    assertionErrors,
  };

  if (options.writeReport !== false) {
    await writeEvalReport(result, { rootDir: options.reportRoot, persist: true });
  }

  return result;
}
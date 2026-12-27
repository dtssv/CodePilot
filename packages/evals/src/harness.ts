/** Runs one task: workspace, runner, verdict, optional report. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { EvalTask, ReferenceTurn } from "./plan.js";
import { writeEvalReport } from "./report.js";
import type { HostRunner } from "./runners/types.js";
import type { EvalUsage, TranscriptEvent } from "./types.js";
import { assertEvalTask, writeFiles } from "./verify.js";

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

/** Copies the task's fixtures into a fresh directory and returns its path. */
export async function materializeFixtures(task: EvalTask, parentDir: string): Promise<string> {
  const workspaceDir = await mkdtemp(path.join(parentDir, `codepilot-eval-${task.id}-`));
  await writeFiles(workspaceDir, task.fixtures);
  return workspaceDir;
}

function withUrl(task: EvalTask, url: string): EvalTask {
  const fill = (text: string): string => text.replaceAll("{{url}}", url);
  const fillTurn = (turn: ReferenceTurn): ReferenceTurn => JSON.parse(fill(JSON.stringify(turn))) as ReferenceTurn;
  return {
    ...task,
    prompts: task.prompts.map(fill),
    reference: task.reference.map((step) => (typeof step === "function" ? (lastResult) => fillTurn(step(lastResult)) : fillTurn(step))),
  };
}

/** Serves the task's page on loopback while `body` runs. */
async function withPage<T>(task: EvalTask, body: (task: EvalTask) => Promise<T>): Promise<T> {
  if (task.page === undefined) return body(task);
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(task.page);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    return await body(withUrl(task, `http://127.0.0.1:${(server.address() as AddressInfo).port}/`));
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

export async function runEvalCase(task: EvalTask, runner: HostRunner, options: RunEvalCaseOptions = {}): Promise<EvalRunResult> {
  const parent = options.workspaceParent ?? path.join(os.tmpdir(), "codepilot-evals");
  await mkdir(parent, { recursive: true });
  const workspaceDir = await materializeFixtures(task, parent);

  const { transcript, usage } = await withPage(task, (ready) => runner.run(ready, workspaceDir));
  const assertionErrors = await assertEvalTask(task, workspaceDir, transcript);

  const result: EvalRunResult = {
    taskId: task.id,
    workspaceDir,
    transcript,
    usage,
    runnerKind: runner.kind,
    passed: assertionErrors.length === 0,
    assertionErrors,
  };
  if (options.writeReport !== false) {
    await writeEvalReport(result, {
      rootDir: options.reportRoot,
      persist: true,
    });
  }
  return result;
}

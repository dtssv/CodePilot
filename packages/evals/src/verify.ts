/**
 * Judges a finished run from its answer, its tool calls and the files it left.
 */
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveSandbox } from "@codepilot/sandbox/policyResolve.js";
import { modelShellEnv, shellQuote, wrapCommand } from "@codepilot/sandbox/wrap.js";
import type { EvalFixtureFile, EvalTask } from "./plan.js";
import type { TranscriptEvent } from "./types.js";

const HIDDEN_TEST_TIMEOUT_MS = 60_000;

/**
 * Added to every hidden test file. Code under test that exits the process with
 * status 0 on import would otherwise count as a passing file.
 */
const REACHED_THE_END = "every hidden test was registered";

export async function writeFiles(root: string, files: readonly EvalFixtureFile[]): Promise<void> {
  for (const file of files) {
    const dest = path.join(root, file.path);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, file.content, "utf8");
  }
}

/** The assistant text that followed the last thing the user said. */
export function finalAnswer(transcript: readonly TranscriptEvent[]): string {
  const lastUser = transcript.map((e) => e.role).lastIndexOf("user");
  const replies = transcript.slice(lastUser + 1).filter((e) => e.role === "assistant");
  return replies.at(-1)?.content ?? "";
}

function windowsQuoteArg(value: string): string {
  if (value.length > 0 && !/[\s"]/u.test(value)) return value;
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, "$1$1")}"`;
}

/** Null when the hidden tests pass, otherwise what went wrong. */
async function runHiddenTests(workspaceDir: string, files: readonly EvalFixtureFile[]): Promise<string | null> {
  await writeFiles(
    workspaceDir,
    files.map((f) => ({
      ...f,
      content: `${f.content}\ntest(${JSON.stringify(REACHED_THE_END)}, () => {});\n`,
    })),
  );
  const argv = [process.execPath, "--test", "--test-reporter=tap", ...files.map((f) => f.path)];
  // The tests import code a model wrote, so try to ride the same confinement
  // its shell commands had. Windows has no universal backend (and a WSL wrap
  // cannot launch the Windows node binary), so allow the portable fallback
  // there rather than failing the harness outright.
  const isWin = process.platform === "win32";
  const policy = resolveSandbox({ network: false, fallback: "allow-unsandboxed" }, workspaceDir);
  const command = isWin ? argv.map(windowsQuoteArg).join(" ") : argv.map(shellQuote).join(" ");
  const wrapped = wrapCommand(command, policy, isWin ? { backend: "none" } : undefined);
  const env = modelShellEnv();
  // Set by an outer `node --test`; makes the inner one report to its parent.
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;

  const { code, output } = await new Promise<{
    code: number | null;
    output: string;
  }>((resolve, reject) => {
    // `shell: true` gives Node's Windows-safe cmd.exe quoting path; passing a
    // pre-quoted command through spawn args gets its quotes escaped by libuv.
    const child = spawn(wrapped.command, {
      cwd: workspaceDir,
      env,
      shell: true,
      windowsHide: true,
      timeout: HIDDEN_TEST_TIMEOUT_MS,
    });
    let text = "";
    child.stdout.on("data", (chunk) => (text += String(chunk)));
    child.stderr.on("data", (chunk) => (text += String(chunk)));
    child.on("error", reject);
    child.on("close", (exit) => resolve({ code: exit, output: text }));
  });
  const reached = output.split(`- ${REACHED_THE_END}`).length - 1;
  if (code === 0 && reached >= files.length) return null;
  const failed = [...output.matchAll(/^\s*not ok \d+ - (.*)$/gm)].map((m) => m[1]);
  return failed.length > 0 ? `hidden tests failed: ${failed.join("; ")}` : `hidden tests did not finish (exit ${code}): ${output.slice(-400)}`;
}

export async function assertEvalTask(task: EvalTask, workspaceDir: string, transcript: readonly TranscriptEvent[]): Promise<string[]> {
  const { assertions } = task;
  const errors: string[] = [];
  const answer = finalAnswer(transcript);
  const tools = new Set(transcript.flatMap((e) => (e.toolName ? [e.toolName] : [])));
  const quoted = JSON.stringify(answer.slice(0, 200));

  for (const name of assertions.toolsUsed ?? []) {
    if (!tools.has(name)) errors.push(`${name} was never called; called: ${[...tools].join(", ") || "nothing"}`);
  }
  for (const text of assertions.answerIncludes ?? []) {
    if (!answer.includes(text)) errors.push(`answer lacks ${JSON.stringify(text)}: ${quoted}`);
  }
  for (const text of assertions.answerExcludes ?? []) {
    if (answer.includes(text)) errors.push(`answer wrongly contains ${JSON.stringify(text)}: ${quoted}`);
  }
  if (assertions.answerMatches && !assertions.answerMatches.test(answer)) {
    errors.push(`answer does not match ${assertions.answerMatches}: ${quoted}`);
  }
  if (assertions.compacted && !transcript.some((e) => e.compaction)) {
    errors.push("the history was never summarised");
  }
  for (const check of assertions.files ?? []) {
    const text = await readFile(path.join(workspaceDir, check.path), "utf8").catch(() => null);
    if (text === null) errors.push(`${check.path} is missing`);
    else if (!text.includes(check.includes)) errors.push(`${check.path} lacks ${JSON.stringify(check.includes)}`);
  }
  for (const file of assertions.absentFiles ?? []) {
    const text = await readFile(path.join(workspaceDir, file), "utf8").catch(() => null);
    if (text !== null) errors.push(`${file} should not exist`);
  }
  if (assertions.hiddenTests) {
    const failure = await runHiddenTests(workspaceDir, assertions.hiddenTests);
    if (failure) errors.push(failure);
  }
  return errors;
}

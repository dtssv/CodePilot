#!/usr/bin/env node
import { EVAL_TASKS } from "./plan.js";
import { runEvalCase } from "./harness.js";
import { createScriptedRunner } from "./runners/scripted.js";
import { resolveRunnerTarget, DEFAULT_DOCKER_RUNNER_PLAN } from "./docker.js";

async function main(): Promise<number> {
  const target = resolveRunnerTarget(DEFAULT_DOCKER_RUNNER_PLAN);
  if (target !== "host") {
    console.error("Only host runner is implemented in v1.");
    return 1;
  }

  const runner = createScriptedRunner();
  let failed = 0;

  for (const task of EVAL_TASKS) {
    const result = await runEvalCase(task, runner);
    if (!result.passed) {
      failed += 1;
      console.error(`FAIL ${task.id}:`, result.assertionErrors.join("; "));
    } else {
      console.log(`ok ${task.id}`);
    }
  }

  return failed > 0 ? 1 : 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(err);
    process.exitCode = 1;
  },
);
#!/usr/bin/env node
import { EVAL_TASKS } from "./plan.js";
import { runEvalCase } from "./harness.js";
import { unavailableReason } from "./availability.js";
import { createReferenceRunner } from "./runners/reference.js";
import { resolveRunnerTarget, DEFAULT_DOCKER_RUNNER_PLAN } from "./docker.js";

async function main(): Promise<number> {
  const target = resolveRunnerTarget(DEFAULT_DOCKER_RUNNER_PLAN);
  if (target !== "host") {
    console.error("Only the host runner is implemented.");
    return 1;
  }

  const runner = createReferenceRunner();
  let failed = 0;

  for (const task of EVAL_TASKS) {
    const reason = await unavailableReason(task);
    if (reason) {
      console.log(`skip ${task.id}: ${reason}`);
      continue;
    }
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

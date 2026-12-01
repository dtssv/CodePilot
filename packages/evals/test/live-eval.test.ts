import { describe, expect, it } from "vitest";
import { EVAL_TASKS } from "../src/plan.js";
import { runEvalCase } from "../src/harness.js";
import { createLiveSessionHostRunner } from "../src/runners/sessionHost.js";

/**
 * Gated live-model eval suite: runs one representative task per core category
 * (edit, search, bash, permission-deny, compaction) when `LLM_API_KEY` is set.
 * Skipped automatically in credential-free CI/local runs.
 */
const LIVE_TASK_IDS = [
  "edit-fix-typo",
  "search-grep-symbol",
  "bash-echo",
  "permission-deny-bash",
  "compaction-long-thread",
] as const;

const hasLiveKey = Boolean(process.env.LLM_API_KEY?.trim());

// Runs without credentials: an id missing from plan.ts used to be skipped silently.
describe("live eval task ids", () => {
  it("every live task id exists in the plan", () => {
    expect(LIVE_TASK_IDS.filter((id) => !EVAL_TASKS.some((t) => t.id === id))).toEqual([]);
  });
});

describe.skipIf(!hasLiveKey)("live model evals (gated on LLM_API_KEY)", () => {
  const runner = createLiveSessionHostRunner();

  for (const id of LIVE_TASK_IDS) {
    const task = EVAL_TASKS.find((t) => t.id === id);
    if (!task) continue;
    it(
      `${task.category}: ${task.id}`,
      async () => {
        const res = await runEvalCase(task, runner, { writeReport: true });
        expect(res.assertionErrors).toEqual([]);
        expect(res.passed).toBe(true);
      },
      120_000,
    );
  }
});

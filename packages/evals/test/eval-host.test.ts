import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { unavailableReason } from "../src/availability.js";
import { runEvalCase } from "../src/harness.js";
import { EVAL_TASKS, type EvalCategory, type EvalTask } from "../src/plan.js";
import { createReferenceRunner } from "../src/runners/reference.js";

const reportRoot = path.join(tmpdir(), `codepilot-evals-host-${process.pid}`);

const usesNetwork = (task: EvalTask): boolean => typeof task.needs === "object";

describe("eval tasks through a real session", () => {
  const reference = createReferenceRunner();
  const idle = createReferenceRunner((task) => task.prompts.map(() => ({ text: "Done." })));
  // Repeats the request back, which must never count as an answer.
  const parrot = createReferenceRunner((task) => task.prompts.map((text) => ({ text })));

  for (const task of EVAL_TASKS) {
    // An outage elsewhere must not fail a build, so public pages are opt-in.
    it.skipIf(usesNetwork(task) && process.env.EVAL_ONLINE !== "1")(
      `${task.id}: the reference solution passes`,
      async (ctx) => {
        const reason = await unavailableReason(task);
        if (reason) return ctx.skip(reason);
        const result = await runEvalCase(task, reference, { reportRoot });
        expect(result.assertionErrors).toEqual([]);
      },
      120_000,
    );

    it(`${task.id}: claiming to be done fails`, async () => {
      const result = await runEvalCase(task, idle, { writeReport: false });
      expect(result.passed).toBe(false);
    }, 120_000);

    it(`${task.id}: repeating the request fails`, async () => {
      const result = await runEvalCase(task, parrot, { writeReport: false });
      expect(result.passed).toBe(false);
    }, 120_000);
  }

  it("covers every category and has unique ids", () => {
    const categories: Record<EvalCategory, true> = {
      edit: true,
      search: true,
      bash: true,
      "permission-deny": true,
      compaction: true,
      "long-task": true,
      browser: true,
      "code-mode": true,
      web: true,
    };
    expect(new Set(EVAL_TASKS.map((t) => t.category))).toEqual(new Set(Object.keys(categories)));
    expect(new Set(EVAL_TASKS.map((t) => t.id)).size).toBe(EVAL_TASKS.length);
  });
});

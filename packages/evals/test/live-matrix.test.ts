import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { unavailableReason } from "../src/availability.js";
import { EVAL_TASKS, type EvalTask } from "../src/plan.js";
import { formatMatrixReport, heuristicAblationVariants, perModel, runMatrix, writeMatrixReport } from "../src/matrix.js";
import type { RecordReplayMode } from "../src/recorder.js";
import type { ModelPricing } from "../src/types.js";

/**
 * Real-model runs. They spend tokens, so they need CODEPILOT_EVAL_MATRIX=1 and
 * LLM_API_KEY; the README lists the knobs. A low score is data, not a test
 * failure: only the suite's own invariants are asserted.
 */
const enabled = process.env.CODEPILOT_EVAL_MATRIX === "1" && Boolean(process.env.LLM_API_KEY?.trim());
const list = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

describe.skipIf(!enabled)("live eval matrix (gated on CODEPILOT_EVAL_MATRIX=1 + LLM_API_KEY)", () => {
  it(
    "runs every task x variant x repetition and writes a pass@k / cost report",
    async () => {
      const repetitions = Number(process.env.EVAL_REPETITIONS ?? "5");
      const priceIn = process.env.EVAL_PRICE_IN;
      const priceOut = process.env.EVAL_PRICE_OUT;
      const pricing: ModelPricing | undefined = priceIn && priceOut ? { inputPerMTok: Number(priceIn), outputPerMTok: Number(priceOut) } : undefined;
      const wanted = list(process.env.EVAL_VARIANTS ?? "baseline");
      const variantsFor = (model?: string) =>
        heuristicAblationVariants({
          ...(pricing ? { pricing } : {}),
          ...(model ? { model } : {}),
        }).filter((v) => wanted.includes(v.id));
      const models = list(process.env.LLM_MODELS);
      const variants = models.length > 0 ? perModel(models, variantsFor) : variantsFor();
      const taskIds = list(process.env.EVAL_TASKS);
      const selected = taskIds.length > 0 ? EVAL_TASKS.filter((t) => taskIds.includes(t.id)) : EVAL_TASKS;
      const tasks: EvalTask[] = [];
      for (const task of selected) {
        const reason = await unavailableReason(task);
        if (reason) console.log(`skip ${task.id}: ${reason}`);
        else tasks.push(task);
      }
      expect(variants.length).toBeGreaterThan(0);
      expect(tasks.length).toBeGreaterThan(0);

      const gateway = process.env.LLM_BASE_URL ? new URL(process.env.LLM_BASE_URL).host : undefined;
      const report = await runMatrix({
        tasks,
        variants,
        repetitions,
        ...(process.env.EVAL_CASSETTE_DIR
          ? {
              cassetteDir: path.resolve(process.env.EVAL_CASSETTE_DIR),
              recordMode: (process.env.EVAL_RECORD_MODE as RecordReplayMode | undefined) ?? "auto",
              ...(gateway ? { recordInclude: (u: URL) => u.host === gateway } : {}),
            }
          : {}),
        onArm: (r) => console.log(`[${r.variantId}] ${r.taskId} #${r.repetition}: ${r.outcome}${r.error ? ` (${r.error})` : ""}`),
      });
      const dir = await writeMatrixReport(report, path.join(tmpdir(), `codepilot-evals-matrix-${process.pid}`));
      console.log(formatMatrixReport(report));
      console.log(`matrix report: ${dir}`);
      expect(report.records).toHaveLength(tasks.length * variants.length * repetitions);
    },
    6 * 60 * 60 * 1000,
  );
});

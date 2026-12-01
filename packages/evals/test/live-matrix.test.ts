import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { EVAL_TASKS } from "../src/plan.js";
import {
  formatMatrixReport,
  heuristicAblationVariants,
  runMatrix,
  writeMatrixReport,
} from "../src/matrix.js";
import type { RecordReplayMode } from "../src/recorder.js";
import type { ModelPricing } from "../src/types.js";

/**
 * Gated real-model matrix (M2 skeleton): variants x repetitions with pass@k and
 * cost. Opt-in because it spends tokens: needs CODEPILOT_EVAL_MATRIX=1 and
 * LLM_API_KEY. Knobs: EVAL_REPETITIONS (default 5), EVAL_VARIANTS (default
 * "baseline"; see heuristicAblationVariants), EVAL_TASKS (comma list of ids),
 * EVAL_PRICE_IN / EVAL_PRICE_OUT (USD per million tokens), EVAL_CASSETTE_DIR,
 * EVAL_RECORD_MODE (auto|record|replay|passthrough).
 * Low scores are data, not test failures: only suite invariants are asserted.
 */
const enabled = process.env.CODEPILOT_EVAL_MATRIX === "1" && Boolean(process.env.LLM_API_KEY?.trim());
const list = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

const packageRoot = fileURLToPath(new URL("..", import.meta.url));

describe.skipIf(!enabled)("live eval matrix (gated on CODEPILOT_EVAL_MATRIX=1 + LLM_API_KEY)", () => {
  it(
    "runs every task x variant x repetition and writes a pass@k / cost report",
    async () => {
      const repetitions = Number(process.env.EVAL_REPETITIONS ?? "5");
      const priceIn = process.env.EVAL_PRICE_IN;
      const priceOut = process.env.EVAL_PRICE_OUT;
      const pricing: ModelPricing | undefined =
        priceIn && priceOut ? { inputPerMTok: Number(priceIn), outputPerMTok: Number(priceOut) } : undefined;
      const wanted = list(process.env.EVAL_VARIANTS);
      const variants = heuristicAblationVariants(pricing ? { pricing } : {}).filter((v) =>
        (wanted.length > 0 ? wanted : ["baseline"]).includes(v.id),
      );
      const taskIds = list(process.env.EVAL_TASKS);
      const tasks = taskIds.length > 0 ? EVAL_TASKS.filter((t) => taskIds.includes(t.id)) : EVAL_TASKS;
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
        onArm: (r) =>
          console.log(`[${r.variantId}] ${r.taskId} #${r.repetition}: ${r.outcome}${r.error ? ` (${r.error})` : ""}`),
      });
      const dir = await writeMatrixReport(report, path.join(packageRoot, ".eval"));
      console.log(formatMatrixReport(report));
      console.log(`matrix report: ${dir}`);
      expect(report.records).toHaveLength(tasks.length * variants.length * repetitions);
    },
    6 * 60 * 60 * 1000,
  );
});

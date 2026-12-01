import { describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EVAL_TASKS } from "../src/plan.js";
import { runEvalCase } from "../src/harness.js";
import { createScriptedRunner } from "../src/runners/scripted.js";

const packageRoot = path.dirname(fileURLToPath(new URL("..", import.meta.url)));
const reportRoot = path.join(packageRoot, ".eval");

describe("eval:host scripted suite", () => {
  const runner = createScriptedRunner();

  it.each(EVAL_TASKS.map((t) => [t.id, t] as const))("passes %s", async (_id, task) => {
    const result = await runEvalCase(task, runner, {
      reportRoot,
      writeReport: true,
    });
    expect(result.assertionErrors, result.assertionErrors.join("\n")).toEqual([]);
    expect(result.passed).toBe(true);
  });

  it("covers all required categories", () => {
    const categories = new Set(EVAL_TASKS.map((t) => t.category));
    expect(categories.has("edit")).toBe(true);
    expect(categories.has("search")).toBe(true);
    expect(categories.has("bash")).toBe(true);
    expect(categories.has("permission-deny")).toBe(true);
    expect(categories.has("compaction")).toBe(true);
    expect(EVAL_TASKS.length).toBe(10);
  });
});
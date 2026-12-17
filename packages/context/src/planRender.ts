// Projection of the structured plan event into the compact checkbox block
// shared by the system-prompt volatile tail and the loop's per-turn runtime
// context. Kept beside the other transcript/context projections so neither
// consumer has to depend on prompt assembly.

import type { PlanStep } from "@codepilot/contracts/blocks.js";

/** Render the live plan checkbox block, or "" when there is no plan yet. */
export function renderPlanBlock(plan: PlanStep[] | undefined): string {
  if (!plan || plan.length === 0) return "";
  const lines = plan.map((s) => {
    const mark =
      s.status === "completed" ? "[x]" : s.status === "in_progress" ? "[~]" : "[ ]";
    return `${mark} ${s.id} — ${s.title} (${s.status})`;
  });
  return `<plan>
${lines.join("\n")}
</plan>`;
}

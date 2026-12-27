import { SubagentAdmission } from "@codepilot/subagent/subagentAdmission.js";

/** Rebuild the task-tool spawn gate and optionally restore prior admits. */
export function resetTaskAdmission(
  tool: {
    admission?: SubagentAdmission;
    maxDepth?: number;
    maxThreads?: number;
    maxTotal?: number;
  },
  spawned = 0,
): SubagentAdmission {
  const admission = new SubagentAdmission({
    maxDepth: tool.maxDepth,
    maxThreads: tool.maxThreads,
    maxTotal: tool.maxTotal,
  });
  tool.admission = admission;
  for (let i = 0; i < spawned; i++) {
    const result = admission.admit({ via: "task", count: 1, depth: 0 });
    if (result.ok) result.lease.release();
  }
  return admission;
}

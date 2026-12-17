// Replay-policy regression for tools whose permission tier understates their
// side effects. The kill matrix proved the end-to-end consequence (a crashed
// `task` dispatch sealed replay-safe invites a blind duplicate sub-agent
// tree); these unit assertions lock the declarations themselves.

import { describe, expect, it } from "vitest";

import { effectiveReplayPolicy } from "@codepilot/toolkernel/types.js";
import { taskTool } from "@codepilot/subagent/task.js";
import { makeMcpMetaTool } from "@codepilot/tools/mcp_tool.js";
import { ToolRegistry } from "@codepilot/toolkernel/types.js";
import { startNewTaskTool } from "@codepilot/tools/start_new_task.js";
import { memoryWriteTool } from "@codepilot/tools/memory_write.js";

describe("replay policy for hidden-side-effect tools", () => {
  it("task is never replay-safe: dispatching spawns a mutating sub-agent tree", () => {
    expect(taskTool.permission).toBe("read");
    expect(effectiveReplayPolicy(taskTool)).toBe("never");
  });

  it("mcp_tool is never replay-safe: call/batch execute arbitrary remote operations", () => {
    expect(effectiveReplayPolicy(makeMcpMetaTool(() => new ToolRegistry()))).toBe("never");
  });

  it("start_new_task is never replay-safe: archiving is one-way", () => {
    expect(effectiveReplayPolicy(startNewTaskTool)).toBe("never");
  });

  it("memory_write keeps its explicit never", () => {
    expect(effectiveReplayPolicy(memoryWriteTool)).toBe("never");
  });
});

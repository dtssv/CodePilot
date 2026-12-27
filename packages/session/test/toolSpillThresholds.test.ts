import { describe, expect, it } from "vitest";

import { readFileTool, grepTool, webFetchTool } from "@codepilot/session/tools/index.js";

describe("per-tool spill thresholds", () => {
  it("exposes the inline artifact thresholds on the tool contracts", () => {
    expect(readFileTool.spillThreshold).toBe(60_000);
    expect(grepTool.spillThreshold).toBe(6_000);
    expect(webFetchTool.spillThreshold).toBe(20_000);
  });
});

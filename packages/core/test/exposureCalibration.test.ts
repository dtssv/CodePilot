// Calibration invariants for builtin tool exposure, beyond what
// deferredWire.test.ts already pins — these encode the reasons behind the
// classifications so a future edit that breaks one fails with the evidence
// attached instead of silently re-shaping the wire.
import { describe, expect, it } from "vitest";
import { globTool } from "@codepilot/tools/glob.js";
import { grepTool } from "@codepilot/tools/grep.js";
import { lsTool } from "@codepilot/tools/ls.js";
import { readFileTool } from "@codepilot/tools/read_file.js";
import { imageGenTool } from "@codepilot/tools/image_gen.js";
import { videoGenTool } from "@codepilot/tools/video_gen.js";
import { toolExposure } from "@codepilot/toolkernel/wirePolicy.js";
import type { ToolDef } from "@codepilot/toolkernel/types.js";
import { listAdvertisedToolNames } from "@codepilot/agentloop/toolSelection.js";
import { buildSubagentToolRegistry } from "@codepilot/subagent/subagentTools.js";

describe("exposure calibration invariants", () => {
  it("broad code-search primitives stay direct while directory listing composes through code_mode", () => {
    // glob/grep/read_file carry the main search loop. ls duplicates the
    // code_mode ls() helper in normal sessions, so its deferred declaration
    // keeps one overlapping primitive off the direct wire.
    for (const tool of [globTool, grepTool, readFileTool]) {
      expect(toolExposure(tool as ToolDef)).toBe("direct");
    }
    expect(toolExposure(lsTool as ToolDef)).toBe("deferred");
  });

  it("sub-agent search keeps glob/grep/read_file/ls together because it has no code_mode discovery path", () => {
    const registry = buildSubagentToolRegistry("explore");
    const names = listAdvertisedToolNames(registry, "agent", { deferredWire: true });
    for (const name of ["glob", "grep", "read_file", "ls"]) {
      expect(names).toContain(name);
    }
  });

  it("media generation is deferred-reachable when its endpoint is configured", () => {
    // Generation is explicit user intent and already high-latency/cost. The
    // direct wire does not need to carry two large media schemas in every
    // configured session: discovery through code_mode reaches the same leaf
    // tools, while unconfigured endpoints remain visible as latent capability
    // guidance instead of raw API improvisation.
    for (const tool of [imageGenTool, videoGenTool]) {
      expect(toolExposure(tool as ToolDef)).toBe("deferred");
    }
  });
});

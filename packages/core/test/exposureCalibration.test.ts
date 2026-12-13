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

describe("exposure calibration invariants", () => {
  it("read-discovery family is uniform — glob/grep/read_file/ls share one exposure", () => {
    // The subagent prompt instructs firing these together in one turn; mixed
    // exposure makes that instruction impossible for the deferred members
    // (they would each cost a tools.search round-trip first).
    const exposures = [globTool, grepTool, readFileTool, lsTool].map((t) => toolExposure(t as ToolDef));
    expect(new Set(exposures).size).toBe(1);
    expect(exposures[0]).toBe("direct");
  });

  it("media generation is direct-wire when its endpoint is configured", () => {
    // Generation is explicit user intent and already high-latency/cost; hiding
    // it behind tools.search/describe adds several LLM round-trips before the
    // real call. read_image stays deferred for now: it was not the discovery
    // cost in the incident, and because it is always registered, direct exposure
    // would tax every ordinary session's wire prefix without evidence that it
    // reduces provider round-trips.
    for (const tool of [imageGenTool, videoGenTool]) {
      expect(toolExposure(tool as ToolDef)).toBe("direct");
    }
  });
});

// Calibration invariants for builtin tool exposure, beyond what
// deferredWire.test.ts already pins — these encode the reasons behind the
// classifications so a future edit that breaks one fails with the evidence
// attached instead of silently re-shaping the wire.
import { describe, expect, it } from "vitest";
import { globTool } from "../src/tools/glob.js";
import { grepTool } from "../src/tools/grep.js";
import { lsTool } from "../src/tools/ls.js";
import { readFileTool } from "../src/tools/read_file.js";
import { toolExposure } from "../src/tools/wirePolicy.js";
import type { ToolDef } from "../src/tools/types.js";

describe("exposure calibration invariants", () => {
  it("read-discovery family is uniform — glob/grep/read_file/ls share one exposure", () => {
    // The subagent prompt instructs firing these together in one turn; mixed
    // exposure makes that instruction impossible for the deferred members
    // (they would each cost a tools.search round-trip first).
    const exposures = [globTool, grepTool, readFileTool, lsTool].map((t) => toolExposure(t as ToolDef));
    expect(new Set(exposures).size).toBe(1);
    expect(exposures[0]).toBe("direct");
  });
});

// Session compaction keeps local summary/hard-trim as the baseline and an
// explicit provider-native opt-in for wires that bind opaque compaction
// windows. Legacy independent prune/checkpoint/budget-reset knobs stay gone.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CodepilotConfigSchema } from "@codepilot/config/schema.js";
import { decideAttemptSizeRecovery } from "@codepilot/agentloop/agent-run/sizeRecovery.js";

const here = dirname(fileURLToPath(import.meta.url));
const coreSrc = join(here, "../src");

function src(rel: string): string {
  return readFileSync(join(coreSrc, rel), "utf-8");
}

describe("compaction mechanism convergence", () => {
  it("rejects deleted compaction knobs at the config boundary", () => {
    expect(() => CodepilotConfigSchema.parse({ toolResultPrune: true })).toThrow();
    expect(() => CodepilotConfigSchema.parse({ toolResultPruneMinChars: 200 })).toThrow();
    expect(() => CodepilotConfigSchema.parse({ toolResultPruneTriggerChars: 1000 })).toThrow();
    expect(CodepilotConfigSchema.parse({ nativeCompaction: true }).nativeCompaction).toBe(true);
    expect(() => CodepilotConfigSchema.parse({ maxContextTokens: 8_000 })).toThrow();
    expect(() => CodepilotConfigSchema.parse({ maxToolResultsInContext: 6 })).toThrow();
  });

  it("session source has no independent prune, checkpoint, or budget-reset rewrite", () => {
    const session = src("session.ts");
    const bind = src("compactionBind.ts");
    const economy = src("sessionCompaction.ts");
    const stop = src("sessionPromptStoploop.ts");
    const deps = src("sessionPromptDeps.ts");
    expect(session).not.toMatch(/maybePruneToolResults|maybeCheckpoint/);
    expect(bind).not.toMatch(/sessionMaybePruneToolResults|sessionResetTokenBudget|microFoldEventFromPlan/);
    expect(economy).not.toMatch(/maybeCheckpoint/);
    expect(stop).not.toMatch(/maybePruneToolResults|maybeCheckpoint/);
    expect(deps).not.toMatch(/pruneNow|resetTokenBudget/);
    // Provider-native adoption is a single explicit path wired through deps.
    expect(deps).toMatch(/nativeCompaction/);
    expect(deps).toMatch(/adoptNativeCompactionWindow/);
    expect(src("nativeCompaction.ts")).toMatch(/nativeCompactionWindowFromItem|adoptNativeCompactionWindow/);
  });

  it("overflow recovery stops after summary compaction and send-view shrink", () => {
    expect(
      decideAttemptSizeRecovery({
        failureKind: "context_overflow",
        payloadAttempt: 0,
        overflowAttempt: 3,
        emergencyCompactionEnabled: true,
        compactNowAvailable: true,
        overflowCompacted: true,
      }),
    ).toEqual({ kind: "none" });
  });
});

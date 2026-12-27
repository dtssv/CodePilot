// Session compaction keeps two mechanisms: disk offload of oversized payloads,
// and summary compaction of history. Extra independent rewrite paths must not
// remain as config knobs, session methods, or overflow fallbacks.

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
    expect(() => CodepilotConfigSchema.parse({ nativeCompaction: true })).toThrow();
    expect(() => CodepilotConfigSchema.parse({ maxContextTokens: 8_000 })).toThrow();
    expect(() => CodepilotConfigSchema.parse({ maxToolResultsInContext: 6 })).toThrow();
  });

  it("session source has no independent prune, checkpoint, native, or budget-reset rewrite", () => {
    const session = src("session.ts");
    const bind = src("compactionBind.ts");
    const economy = src("sessionCompaction.ts");
    const stop = src("sessionPromptStoploop.ts");
    const deps = src("sessionPromptDeps.ts");
    expect(session).not.toMatch(/maybePruneToolResults|maybeCheckpoint/);
    expect(bind).not.toMatch(/sessionMaybePruneToolResults|sessionResetTokenBudget|microFoldEventFromPlan/);
    expect(economy).not.toMatch(/maybeCheckpoint|nativeCompaction/);
    expect(stop).not.toMatch(/maybePruneToolResults|maybeCheckpoint/);
    expect(deps).not.toMatch(/pruneNow|resetTokenBudget|nativeCompaction|adoptNativeCompactionWindow/);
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

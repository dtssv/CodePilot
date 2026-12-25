import { describe, expect, it } from "vitest";
import type { Event } from "@codepilot/contracts";
import {
  domTranscriptProjectionPolicy,
  projectTranscriptIntoState,
  type ProjectionNoticeCopy,
  type TranscriptProjectionAdapter,
  type TranscriptRowSkeleton,
} from "../src/index.js";

type TestRow = { skeleton: TranscriptRowSkeleton; at: number };

const adapter: TranscriptProjectionAdapter<TestRow> = {
  policy: domTranscriptProjectionPolicy,
  toSkeleton: (row) => row.skeleton,
  fromSkeleton: (skeleton, context) => ({ skeleton, at: context.at }),
};

const copy: ProjectionNoticeCopy = {
  providerCapabilityDegraded: "degraded",
  switchedProvider: "switched",
  verifyingContinuing: "continuing",
  previousRunInterrupted: "interrupted",
  backgroundSubagentUpdated: "Background sub-agent updated",
  systemNotice: "System notice",
  mode: (mode) => `mode → ${mode}`,
  model: (model) => `model → ${model}`,
  goalPrefix: "Goal",
  editPrefix: "Editing",
  interruptedToolNoun: "tool call",
  stopReasonMax: 120,
};

describe("projectTranscriptIntoState notices", () => {
  it("toasts a live system notice", () => {
    const out = projectTranscriptIntoState(
      { rows: [] as TestRow[], usage: { input: 0, output: 0 } },
      {
        type: "system_notice",
        id: "n1",
        kind: "cache_miss_attributed",
        text: "miss",
      } as Event,
      adapter,
      copy,
    );
    expect(out?.state.notice).toBe("System notice");
    expect(out?.state.rows).toHaveLength(1);
  });

  it("rebuilds the row on replay without toasting the historical notice", () => {
    const out = projectTranscriptIntoState(
      { rows: [] as TestRow[], usage: { input: 0, output: 0 } },
      {
        type: "system_notice",
        id: "n1",
        kind: "cache_miss_attributed",
        text: "miss",
      } as Event,
      adapter,
      copy,
      { replay: true },
    );
    expect(out?.state.rows).toHaveLength(1);
    expect(out?.state.notice).toBeUndefined();
  });
});

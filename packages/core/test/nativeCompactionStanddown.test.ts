// Mutual exclusion: with nativeCompaction on, automatic local summary
// compaction stands down — the two must never rewrite the same history.
// Manual (force) compaction is explicit user intent and must still run.
// Proof by early return: a bare host that would explode inside the machinery
// returns cleanly exactly when the gate fires.

import { describe, expect, it } from "vitest";
import { sessionMaybeCompact } from "../src/session/compactionBind.js";
import { ensureContextUnderWindow, precomputeCompaction } from "../src/session/session-compaction.js";

function bareHost(config: Record<string, unknown>): never {
  // Deliberately incomplete: any path past the gate touches events/model/
  // provider plumbing and throws — which IS the test failure signal.
  return {
    config,
    events: [],
    persisted: [],
    model: "nonexistent-model",
    autoCompactDisabled: false,
  } as never;
}

describe("native compaction mutual exclusion", () => {
  it("automatic maybeCompact stands down when nativeCompaction is on", async () => {
    await expect(
      sessionMaybeCompact(bareHost({ nativeCompaction: true }), {}),
    ).resolves.toBeUndefined();
  });

  it("ensureContextUnderWindow stands down when nativeCompaction is on", async () => {
    await expect(
      ensureContextUnderWindow(bareHost({ nativeCompaction: true })),
    ).resolves.toBeUndefined();
  });

  it("precomputeCompaction stands down when nativeCompaction is on", async () => {
    await expect(
      precomputeCompaction(bareHost({ nativeCompaction: true })),
    ).resolves.toBeUndefined();
  });

  it("autoCompact:false still wins independently (no regression of the master toggle)", async () => {
    await expect(
      sessionMaybeCompact(bareHost({ autoCompact: false }), {}),
    ).resolves.toBeUndefined();
  });
});

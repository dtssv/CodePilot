// Session ids name files under ~/.codepilot/sessions — separators and
// traversal must be rejected at the path builders.

import { describe, expect, it } from "vitest";
import {
  assertValidSessionId,
  sessionPath,
  compressedSessionPath,
  historyArchivePath,
  titleSidecarPath,
  stateSidecarPath,
  inboxSidecarPath,
} from "@codepilot/session-store/paths.js";
import { sessionLockPath } from "@codepilot/session-store/sessionLock.js";

describe("assertValidSessionId", () => {
  it("accepts generated-style ids", () => {
    expect(() =>
      assertValidSessionId("2026-11-29T04-14-50-037Z_ab43aedf"),
    ).not.toThrow();
    expect(() => assertValidSessionId("a")).not.toThrow();
    expect(() => assertValidSessionId("ses_1.2-3")).not.toThrow();
  });

  it("rejects traversal, separators, and empty / oversized ids", () => {
    for (const bad of [
      "",
      "..",
      "../etc/passwd",
      "a/b",
      "a\\b",
      "a b",
      "a:b",
      "x".repeat(129),
    ]) {
      expect(() => assertValidSessionId(bad)).toThrow(/Invalid session id/);
    }
  });

  it("all session path builders enforce the pattern", () => {
    const bad = "../escape";
    for (const fn of [
      sessionPath,
      compressedSessionPath,
      historyArchivePath,
      titleSidecarPath,
      stateSidecarPath,
      inboxSidecarPath,
      sessionLockPath,
    ]) {
      expect(() => fn(bad)).toThrow(/Invalid session id/);
    }
  });
});

import { describe, expect, it } from "vitest";

import {
  pinnedStartKeyAfterPrepend,
  transcriptWindowStart,
} from "../src/components/transcript/transcriptWindow.js";

describe("transcriptWindowStart", () => {
  const keys = ["a", "b", "c", "d", "e"];

  it("mounts the tail when the user has not scrolled up", () => {
    expect(transcriptWindowStart(keys, null, 3)).toBe(2);
  });

  it("keeps the pinned block first after older blocks are prepended", () => {
    const next = ["x", "y", ...keys];
    expect(transcriptWindowStart(next, "c", 3)).toBe(4);
  });

  it("falls back to the tail when the pinned block is gone", () => {
    expect(transcriptWindowStart(keys, "missing", 3)).toBe(2);
  });
});

describe("pinnedStartKeyAfterPrepend", () => {
  it("pins the previously mounted start while the user is reading upward", () => {
    expect(pinnedStartKeyAfterPrepend(["c", "d", "e"], ["a", "b", "c", "d", "e"], 0, null, true)).toBe("c");
  });

  it("leaves the tail window alone while the user is at the bottom", () => {
    expect(pinnedStartKeyAfterPrepend(["c", "d", "e"], ["a", "b", "c", "d", "e"], 0, null, false)).toBeNull();
  });

  it("keeps an existing reveal pin", () => {
    expect(pinnedStartKeyAfterPrepend(["c", "d"], ["a", "c", "d"], 0, "c", true)).toBe("c");
  });
});

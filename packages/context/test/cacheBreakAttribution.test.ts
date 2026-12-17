import { describe, expect, it } from "vitest";
import {
  analyzeCacheWaste,
  analyzeCacheWasteAsync,
  hashPromptPart,
} from "@codepilot/context/cacheStats.js";

describe("cache break attribution", () => {
  it("hashes prompt parts stably", () => {
    expect(hashPromptPart("abc")).toBe(hashPromptPart("abc"));
    expect(hashPromptPart("abc")).not.toBe(hashPromptPart("abd"));
  });

  it("attributes unknown misses with per-tool hash diffs", () => {
    const t0 = {
      at: 1_000,
      model: "m",
      input: 5_000,
      cacheRead: 4_000,
      toolsHash: "aaaa",
      perToolHashes: { bash: "b1", read_file: "r1" },
    };
    const t1 = {
      at: 2_000,
      model: "m",
      input: 5_000,
      cacheRead: 0,
      toolsHash: "bbbb",
      perToolHashes: { bash: "b2", read_file: "r1" },
    };
    const report = analyzeCacheWaste([t0, t1], 60_000);
    const miss = report.misses.find((m) => m.cause === "unknown");
    expect(miss).toBeDefined();
    expect(miss!.breakFields).toEqual(
      expect.arrayContaining(["toolsHash", "perToolHashes"]),
    );
    expect(miss!.toolBreaks).toEqual(["bash"]);
  });

  it("writes a break diff artifact when asked", async () => {
    const refs: string[] = [];
    const report = await analyzeCacheWasteAsync(
      [
        {
          at: 1,
          model: "m",
          input: 5_000,
          cacheRead: 4_000,
          systemHash: "s1",
        },
        {
          at: 2,
          model: "m",
          input: 5_000,
          cacheRead: 0,
          systemHash: "s2",
        },
      ],
      {
        ttlMs: 60_000,
        writeBreakDiff: async (text, hint) => {
          refs.push(`${hint}:${text}`);
          return "artifact:cache-break";
        },
      },
    );
    const miss = report.misses.find((m) => m.cause === "unknown");
    expect(miss?.breakDiffArtifact).toBe("artifact:cache-break");
    expect(refs[0]).toContain("systemHash");
  });
});

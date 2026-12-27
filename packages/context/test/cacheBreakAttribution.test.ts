import { describe, expect, it } from "vitest";
import { serializeSentPrefix } from "../src/cacheAttribution.js";
import { analyzeCacheWaste, analyzeCacheWasteAsync } from "@codepilot/context/cacheStats.js";

const tools = [{ name: "bash", description: "run", inputSchema: { type: "object" } }];
const system = "static system prompt";
const messages = [{ role: "user", content: [{ type: "text", text: "hello" }] }];

describe("cache break attribution", () => {
  it("attributes a tool-schema rewrite from sent prefix bytes", () => {
    const t0 = {
      at: 1_000,
      model: "m",
      input: 5_000,
      cacheRead: 4_000,
      sentPrefix: serializeSentPrefix({ tools, system, messages }),
    };
    const t1 = {
      at: 2_000,
      model: "m",
      input: 5_000,
      cacheRead: 0,
      sentPrefix: serializeSentPrefix({
        tools: [
          {
            name: "bash",
            description: "run differently",
            inputSchema: { type: "object" },
          },
        ],
        system,
        messages,
      }),
    };
    const report = analyzeCacheWaste([t0, t1], 60_000);
    const miss = report.misses.find((m) => m.turnIndex === 1);
    expect(miss?.cause).toBe("tools");
    expect(miss?.breakRegion).toBe("tools");
    expect(miss?.breakOffset).toBeGreaterThanOrEqual(0);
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
          sentPrefix: serializeSentPrefix({ tools, system, messages }),
        },
        {
          at: 2,
          model: "m",
          input: 5_000,
          cacheRead: 0,
          sentPrefix: serializeSentPrefix({
            tools,
            system: "static system prompt CHANGED",
            messages,
          }),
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
    const miss = report.misses.find((m) => m.turnIndex === 1);
    expect(miss?.cause).toBe("system");
    expect(miss?.breakDiffArtifact).toBe("artifact:cache-break");
    expect(refs[0]).toContain("system first differed");
  });
});

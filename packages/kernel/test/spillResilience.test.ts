// A failing artifact write (full disk, quota, unwritable dir) must degrade to
// inline truncation carrying the reason — the command's output is never
// dropped on the floor as a tool error.

import { describe, expect, it } from "vitest";
import { spillHeadTail } from "@codepilot/kernel/spill.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

function ctxWithArtifact(impl: (blob: string, hint?: string) => Promise<string>): ToolContext {
  return {
    cwd: "/tmp",
    sessionId: "s",
    artifact: impl,
  } as unknown as ToolContext;
}

const big = "line\n".repeat(4000); // well over the 8k threshold

describe("spillHeadTail artifact-write failure", () => {
  it("degrades to inline truncation naming the failure reason", async () => {
    const r = await spillHeadTail(
      ctxWithArtifact(async () => {
        throw new Error("ENOSPC: no space left on device");
      }),
      big,
      "bash output",
    );
    expect(r.artifactRef).toBeUndefined();
    expect(r.content).toContain("artifact write failed");
    expect(r.content).toContain("ENOSPC");
    // Head AND tail survive inline — the output is bounded but present.
    expect(r.content.startsWith("line\nline")).toBe(true);
    expect(r.content.endsWith("line\n")).toBe(true);
    expect(r.content.length).toBeLessThan(big.length);
  });

  it("successful spill still references the artifact as before", async () => {
    const r = await spillHeadTail(
      ctxWithArtifact(async () => "art_abc"),
      big,
      "bash output",
    );
    expect(r.artifactRef).toBe("art_abc");
    expect(r.content).toContain("full output in artifact art_abc");
    expect(r.content).not.toContain("artifact write failed");
  });

  it("content under threshold never touches the artifact path at all", async () => {
    let called = false;
    const r = await spillHeadTail(
      ctxWithArtifact(async () => {
        called = true;
        return "art_x";
      }),
      "small",
      "hint",
    );
    expect(called).toBe(false);
    expect(r.content).toBe("small");
  });
});

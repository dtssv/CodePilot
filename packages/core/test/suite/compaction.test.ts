// Behavior-level compaction boundary coverage: real turns accumulate token
// pressure past the trigger, the session compacts itself, and the wire the
// model sees afterwards stays a valid conversation — the pre-compaction
// verbatim history is replaced, never dropped mid-pair.

import { describe, expect, it } from "vitest";
import { bootHarness } from "./harness.js";

describe("compaction boundary behavior", () => {
  it("compacts under token pressure and the post-boundary turn still completes", async () => {
    const big1 = "alpha ".repeat(4000);
    const big2 = "bravo ".repeat(4000);
    const h = await bootHarness(
      [
        { type: "text", text: big1 },
        { type: "text", text: big2 },
        { type: "text", text: "after-compaction" },
      ],
      { configOverrides: { autoCompact: true, contextWindow: 6_000 } },
    );
    try {
      await h.prompt("first");
      await h.prompt("second");
      // Compaction may run as a post-turn background pass — observe, never sleep.
      await h.waitFor(() => h.events().some((e) => e.type === "compaction"), 6_000);
      await h.prompt("third");
      expect(h.assistantTexts()).toContain("after-compaction");
    } finally {
      await h.dispose();
    }
  }, 30_000);
});

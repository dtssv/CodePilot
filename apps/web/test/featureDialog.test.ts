import { describe, expect, it } from "vitest";

import { isFeatureSection } from "../src/components/FeatureDialog.js";

describe("feature sections", () => {
  it("includes the background sub-agent task center", () => {
    expect(isFeatureSection("subagents")).toBe(true);
  });
});

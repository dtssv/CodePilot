import { describe, expect, it } from "vitest";
import { userPromptLineCount, userPromptNeedsFold } from "../src/components/transcript/userPromptFold.js";

describe("user prompt fold", () => {
  it("folds only after the prompt passes 12 lines", () => {
    expect(userPromptNeedsFold(12)).toBe(false);
    expect(userPromptNeedsFold(13)).toBe(true);
  });

  it("counts visual lines from the laid-out height", () => {
    expect(userPromptLineCount(24 * 8, 24)).toBe(8);
    expect(userPromptLineCount(0, 24)).toBe(0);
  });
});

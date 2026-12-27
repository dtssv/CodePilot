import { describe, expect, it } from "vitest";

describe("@codepilot/core Session smoke", () => {
  it("imports Session from core", async () => {
    const core = await import("@codepilot/core");
    expect(core.Session).toBeDefined();
    expect(typeof core.Session).toBe("function");
  });
});

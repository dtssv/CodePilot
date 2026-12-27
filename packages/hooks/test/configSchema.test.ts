import { describe, expect, it } from "vitest";
import { HooksConfigSchema } from "../src/configSchema.js";

describe("hooks config schema", () => {
  it("accepts TurnError hooks and a TurnError fail policy", () => {
    const parsed = HooksConfigSchema.parse({
      TurnError: [{ matcher: "*", command: "true" }],
      failPolicy: { TurnError: "closed" },
    });
    expect(parsed.TurnError).toHaveLength(1);
    expect(parsed.failPolicy?.TurnError).toBe("closed");
  });
});

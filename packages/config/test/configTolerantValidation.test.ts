// Hand-edited or older-build configs drift out of schema shape over time.
// Tolerant validation drops only the malformed entries — a single legacy
// provider must never zero out the whole file.

import { describe, expect, it } from "vitest";
import { validateConfigTolerant } from "../src/merge.js";

describe("validateConfigTolerant", () => {
  it("keeps well-formed providers when a sibling entry is malformed", () => {
    const result = validateConfigTolerant({
      providers: {
        good: {
          provider: "openai",
          baseURL: "https://x.test",
          apiKey: "k",
          models: ["m1"],
        },
        legacy: {
          provider: "openai",
          baseURL: "https://y.test",
          apiKey: "k",
          models: [{ id: "m2", name: "m2" }],
        },
      },
    });
    expect(Object.keys(result.config.providers ?? {}).sort()).toEqual(["good"]);
    expect(result.dropped).toEqual(["providers.legacy"]);
  });

  it("passes clean configs through with nothing dropped", () => {
    const result = validateConfigTolerant({
      providers: {
        good: {
          provider: "openai",
          baseURL: "https://x.test",
          apiKey: "k",
          models: ["m1"],
        },
      },
    });
    expect(Object.keys(result.config.providers ?? {})).toEqual(["good"]);
    expect(result.dropped).toEqual([]);
  });
});

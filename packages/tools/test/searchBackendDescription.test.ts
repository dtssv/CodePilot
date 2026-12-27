// Display-safe projection of the resolved search backend: session headers
// show which backend answers web_search without ever carrying credential
// material — `keyed` is a boolean, never the key. Auto mode (no explicit
// provider) must say so, because fallback means the first backend is a
// starting point, not a guarantee.

import { describe, expect, it } from "vitest";
import { describeSearchBackend } from "../src/web_search/backend.js";

describe("describeSearchBackend", () => {
  it("keyless duckduckgo explicit provider is unkeyed and explicit", () => {
    const d = describeSearchBackend({ provider: "duckduckgo" }, {});
    expect(d).toEqual({
      backend: "duckduckgo",
      mode: "explicit",
      keyed: false,
    });
  });

  it("brave with a conventional env key is keyed without leaking the key", () => {
    const d = describeSearchBackend({ provider: "brave" }, { BRAVE_API_KEY: "secret-value" });
    expect(d.backend).toBe("brave");
    expect(d.keyed).toBe(true);
    expect(JSON.stringify(d)).not.toContain("secret-value");
  });

  it("brave without any key is unkeyed (resolution honest about missing credentials)", () => {
    const d = describeSearchBackend({ provider: "brave" }, {});
    expect(d.keyed).toBe(false);
  });

  it("no explicit provider is auto mode reporting the chain head", () => {
    const d = describeSearchBackend(undefined, {});
    expect(d.mode).toBe("auto");
    expect(typeof d.backend).toBe("string");
    expect(d.backend.length).toBeGreaterThan(0);
  });

  it("custom engine carries engineId for display", () => {
    const d = describeSearchBackend(
      {
        provider: "custom",
        engineId: "searxng",
        endpoint: "https://searx.example",
      },
      {},
    );
    expect(d.backend).toBe("custom");
    expect(d.engineId).toBe("searxng");
    expect(d.mode).toBe("explicit");
  });

  it("config apiKey counts as keyed but never appears in the projection", () => {
    const d = describeSearchBackend({ provider: "brave", apiKey: "cfg-secret" }, {});
    expect(d.keyed).toBe(true);
    expect(JSON.stringify(d)).not.toContain("cfg-secret");
  });
});

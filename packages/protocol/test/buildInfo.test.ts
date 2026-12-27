import { describe, expect, it } from "vitest";

import { BUILD_SHA, BUILD_TIME, buildInfoPayload } from "../src/buildInfo.js";

describe("buildInfo", () => {
  it("dev builds report zero time and empty sha so they never win a freshness vote", () => {
    // vitest runs unpackaged sources: the bundler-injected identifiers are
    // undeclared, so both reads must hit the dev fallback exactly.
    expect(BUILD_TIME).toBe(0);
    expect(BUILD_SHA).toBe("");
  });

  it("payload is one-line JSON with the stable wire keys", () => {
    const payload = buildInfoPayload("1.2.3");
    expect(payload).not.toContain("\n");
    const parsed = JSON.parse(payload);
    expect(Object.keys(parsed).sort()).toEqual(["buildSha", "buildTime", "version"]);
    expect(parsed.version).toBe("1.2.3");
    expect(parsed.buildTime).toBe(0);
  });

  it("version defaults to empty when omitted", () => {
    expect(JSON.parse(buildInfoPayload()).version).toBe("");
  });
});

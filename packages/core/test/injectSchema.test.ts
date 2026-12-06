import { describe, expect, it } from "vitest";

import { SandboxConfigSchema } from "../src/config/schema.js";

describe("sandbox.network.inject schema", () => {
  const base = { mode: "proxy", allow: ["api.github.com"] };

  it("accepts env and command source rules", () => {
    for (const rule of [
      { host: "api.github.com", env: "GITHUB_TOKEN", prefix: "Bearer " },
      { host: "api.github.com", command: "gh auth token" },
      { host: "*.example.com", env: "TOKEN", header: "x-api-key" },
    ]) {
      const parsed = SandboxConfigSchema.parse({ network: { ...base, inject: [rule] } });
      expect(parsed.network).toBeTruthy();
    }
  });

  it("rejects rules with neither or both sources", () => {
    for (const rule of [
      { host: "api.github.com" },
      { host: "api.github.com", env: "A", command: "echo x" },
    ]) {
      expect(() => SandboxConfigSchema.parse({ network: { ...base, inject: [rule] } })).toThrow();
    }
  });

  it("rejects hop-by-hop/framing headers as injection targets", () => {
    for (const header of ["connection", "transfer-encoding", "host", "upgrade", "te"]) {
      expect(() =>
        SandboxConfigSchema.parse({
          network: { ...base, inject: [{ host: "h", env: "E", header }] },
        }),
      ).toThrow();
    }
  });

  it("rejects unknown keys (strict surface)", () => {
    expect(() =>
      SandboxConfigSchema.parse({
        network: { ...base, inject: [{ host: "h", env: "E", extra: 1 }] },
      }),
    ).toThrow();
  });
});

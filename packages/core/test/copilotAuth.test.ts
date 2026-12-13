// copilotAuth pure logic: client-id resolution order (explicit > env > built-in
// default) and the expiry skew check that decides when a stored token must be
// refreshed — a wrong boundary either re-auths needlessly or ships expired tokens.

import { describe, expect, it } from "vitest";

import {
  DEFAULT_GITHUB_CLIENT_ID,
  isCopilotTokenExpiring,
  resolveGithubClientId,
} from "@codepilot/providers/copilotAuth.js";

describe("resolveGithubClientId", () => {
  it("explicit wins over everything", () => {
    expect(resolveGithubClientId("explicit-id")).toBe("explicit-id");
  });

  it("falls back to the env var", () => {
    const prev = process.env.CODEPILOT_GITHUB_CLIENT_ID;
    process.env.CODEPILOT_GITHUB_CLIENT_ID = "env-id";
    try {
      expect(resolveGithubClientId()).toBe("env-id");
    } finally {
      if (prev === undefined) delete process.env.CODEPILOT_GITHUB_CLIENT_ID;
      else process.env.CODEPILOT_GITHUB_CLIENT_ID = prev;
    }
  });

  it("blank explicit falls through to the default", () => {
    delete process.env.CODEPILOT_GITHUB_CLIENT_ID;
    expect(resolveGithubClientId("   ")).toBe(DEFAULT_GITHUB_CLIENT_ID);
  });

  it("nothing configured yields the built-in default", () => {
    delete process.env.CODEPILOT_GITHUB_CLIENT_ID;
    expect(resolveGithubClientId()).toBe(DEFAULT_GITHUB_CLIENT_ID);
  });
});

describe("isCopilotTokenExpiring", () => {
  it("no expiry recorded means not expiring", () => {
    expect(isCopilotTokenExpiring(undefined, 60_000, 1000)).toBe(false);
  });

  it("non-finite expiry means not expiring", () => {
    expect(isCopilotTokenExpiring(Number.NaN, 60_000, 1000)).toBe(false);
  });

  it("within the skew window is expiring", () => {
    expect(isCopilotTokenExpiring(30_000, 60_000, 0)).toBe(true);
  });

  it("outside the skew window is not expiring", () => {
    expect(isCopilotTokenExpiring(120_000, 60_000, 0)).toBe(false);
  });

  it("the exact boundary counts as expiring", () => {
    expect(isCopilotTokenExpiring(60_000, 60_000, 0)).toBe(true);
  });
});

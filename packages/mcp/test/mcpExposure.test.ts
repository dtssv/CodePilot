import { describe, expect, it } from "vitest";
import { mcpReachability, resolveMcpToolExposure } from "@codepilot/mcp/mcpExposure.js";

describe("resolveMcpToolExposure", () => {
  it("defaults to codemode when nothing is configured", () => {
    expect(resolveMcpToolExposure(undefined, undefined, "any_tool")).toBe("codemode");
  });

  it("server exposure applies to all tools", () => {
    expect(resolveMcpToolExposure("hidden", undefined, "a")).toBe("hidden");
    expect(resolveMcpToolExposure("direct", undefined, "b")).toBe("direct");
  });

  it("exact tool names override the server default", () => {
    expect(resolveMcpToolExposure("hidden", { search_code: "direct" }, "search_code")).toBe("direct");
    expect(resolveMcpToolExposure("hidden", { search_code: "direct" }, "other")).toBe("hidden");
  });

  it("star patterns override the server default for matching tools", () => {
    const t = { "get_*": "direct" as const, "delete_*": "hidden" as const };
    expect(resolveMcpToolExposure("codemode", t, "get_user")).toBe("direct");
    expect(resolveMcpToolExposure("codemode", t, "delete_repo")).toBe("hidden");
    expect(resolveMcpToolExposure("codemode", t, "list_repos")).toBe("codemode");
  });

  it("exact names win over patterns even when the pattern comes first", () => {
    const t = { "get_*": "hidden" as const, get_user: "direct" as const };
    expect(resolveMcpToolExposure("codemode", t, "get_user")).toBe("direct");
    expect(resolveMcpToolExposure("codemode", t, "get_repo")).toBe("hidden");
  });

  it("first matching pattern wins", () => {
    const t = { "get_*": "hidden" as const, "get_user*": "direct" as const };
    expect(resolveMcpToolExposure("codemode", t, "get_user_avatar")).toBe("hidden");
  });

  it("keys without a star are not treated as patterns", () => {
    const t = { get_user: "direct" as const };
    expect(resolveMcpToolExposure("codemode", t, "get_user_extra")).toBe("codemode");
  });

  it("star patterns match across the whole name", () => {
    const t = { "*_admin": "hidden" as const };
    expect(resolveMcpToolExposure("codemode", t, "create_admin")).toBe("hidden");
    expect(resolveMcpToolExposure("codemode", t, "admin_panel")).toBe("codemode");
  });
});

describe("mcpReachability", () => {
  it("collapses codemode and deferred into indirect", () => {
    expect(mcpReachability("codemode")).toBe("indirect");
    expect(mcpReachability("deferred")).toBe("indirect");
    expect(mcpReachability("direct")).toBe("direct");
    expect(mcpReachability("hidden")).toBe("hidden");
  });
});

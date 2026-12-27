// Network approval grant shapes: a search is approved as a capability — the
// bare tool rule covers every provider lane — while a fetch keeps per-domain
// grants keyed on the contacted host.

import { describe, expect, it } from "vitest";
import type { ToolPermissionDescriptor } from "@codepilot/contracts/toolDescriptor.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";

// A search carrying a custom endpoint is the case that still prompts: the
// target is not builtin-only, so the tool-level grant is what settles it.
const hosts = ["search.internal.example", "html.duckduckgo.com", "www.bing.com"];
const searchTool: ToolPermissionDescriptor = {
  name: "web_search",
  permission: "network",
  networkTarget: () => ({
    hosts,
    kind: "search",
    method: "GET",
    builtinOnly: false,
  }),
};

describe("network permission grant shape", () => {
  it("proposes the bare tool rule for a search, with no domain-scoped payload", () => {
    const engine = new PermissionEngine({ permissionMode: "ask" });
    const req = engine.buildRequest("req-search", searchTool, { query: "q" });
    expect(req.networkDomain).toBeUndefined();
    expect(req.alwaysProposal?.rules).toEqual(["web_search"]);
    // Transparency: the reason still names every lane the query may reach.
    expect(req.reason).toContain("search.internal.example");
    expect(req.reason).toContain("html.duckduckgo.com");
    expect(req.reason).toContain("www.bing.com");
  });

  it("keeps a single-host network grant to exactly one rule", () => {
    const fetchTool: ToolPermissionDescriptor = {
      name: "web_fetch",
      permission: "network",
      networkTarget: () => ({
        hosts: ["docs.example.com"],
        kind: "fetch",
        method: "GET",
      }),
    };
    const engine = new PermissionEngine({ permissionMode: "ask" });
    const req = engine.buildRequest("req-fetch", fetchTool, {
      url: "https://docs.example.com/x",
    });
    expect(req.alwaysProposal?.rules).toEqual(["web_fetch(domain:docs.example.com)"]);
  });
});

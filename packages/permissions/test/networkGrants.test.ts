// Multi-host network approval grants: a search fallback group can only be
// remembered safely when the recorded rules cover every host the card listed.

import { describe, expect, it } from "vitest";
import type { ToolPermissionDescriptor } from "@codepilot/contracts/toolDescriptor.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";

const hosts = ["html.duckduckgo.com", "www.bing.com", "google.serper.dev"];
const searchTool: ToolPermissionDescriptor = {
  name: "web_search",
  permission: "network",
  networkTarget: () => ({ hosts, kind: "search", method: "GET" }),
};

describe("network permission grant shape", () => {
  it("proposes one allow rule for every listed fallback host", () => {
    const engine = new PermissionEngine({ permissionMode: "ask" });
    const req = engine.buildRequest("req-search", searchTool, { query: "q" });
    expect(req.networkDomain?.hosts).toEqual(hosts);
    expect(req.alwaysProposal).toMatchObject({
      rules: [
        "web_search(domain:html.duckduckgo.com)",
        "web_search(domain:www.bing.com)",
        "web_search(domain:google.serper.dev)",
      ],
    });
    expect(req.alwaysProposal?.why).toContain("every listed host");
  });

  it("keeps a single-host network grant to exactly one rule", () => {
    const fetchTool: ToolPermissionDescriptor = {
      name: "web_fetch",
      permission: "network",
      networkTarget: () => ({ hosts: ["docs.example.com"], kind: "fetch", method: "GET" }),
    };
    const engine = new PermissionEngine({ permissionMode: "ask" });
    const req = engine.buildRequest("req-fetch", fetchTool, { url: "https://docs.example.com/x" });
    expect(req.alwaysProposal?.rules).toEqual(["web_fetch(domain:docs.example.com)"]);
  });
});

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PermissionCard } from "../src/components/transcript/PermissionCard.js";
import type { PendingPermission } from "../src/protocol/client.js";

function visibleText(req: PendingPermission): string {
  const html = renderToStaticMarkup(
    React.createElement(PermissionCard, { req, onDecide: () => {} }),
  );
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

describe("PermissionCard approval profile presentation", () => {

  it("labels a multi-host search grant as covering the listed fallback group", () => {
    const text = visibleText({
      requestId: "req-search-group-ui",
      sessionId: "s1",
      toolName: "web_search",
      input: { query: "current docs" },
      reason: "network access",
      networkDomain: {
        host: "html.duckduckgo.com",
        hosts: ["html.duckduckgo.com", "www.bing.com", "google.serper.dev"],
        kind: "search",
        rule: "web_search(domain:html.duckduckgo.com)",
      },
      alwaysProposal: {
        rules: [
          "web_search(domain:html.duckduckgo.com)",
          "web_search(domain:www.bing.com)",
          "web_search(domain:google.serper.dev)",
        ],
        why: "covers every listed host; a future unlisted fallback host still asks",
      },
    });
    expect(text).toContain("Always allow 3 listed hosts (project)");
    expect(text).toContain("Always allow 3 listed hosts (global)");
    expect(text).toContain("Allow once");
    expect(text).toContain("Deny");
    expect(text).toContain("web_search(domain:google.serper.dev)");
  });

  it("snapshots the shared profile, network scope, and always-grant consequences", () => {
    const text = visibleText({
      requestId: "req-profile-ui",
      sessionId: "s1",
      toolName: "web_fetch",
      input: { url: "https://example.com/install.sh" },
      reason: "network access",
      networkDomain: {
        host: "example.com",
        hosts: ["example.com"],
        kind: "fetch",
        rule: "web_fetch(domain:example.com)",
      },
      profile: {
        permissionMode: "auto-edit",
        sandboxMode: "workspace-write",
        backend: "seatbelt",
        enforcement: "partial",
        missing: ["network-proxy-os-enforcement"],
        network: { mode: "proxy", allowCount: 1, enforcement: "best-effort" },
        filesystem: { strictReadModel: false, writableRootCount: 1, readableRootCount: 0, protectedSubpathCount: 0 },
        classifierActive: false,
        ignoringPersistedAllows: false,
        summary: ["Permission mode: auto-edit.", "Network proxy is best-effort."],
        warnings: ["Network allowlist is not OS-enforced."],
      },
    });
    expect(text).toContain("Permission mode: auto-edit.");
    expect(text).toContain("Network proxy is best-effort.");
    expect(text).toContain("Network allowlist is not OS-enforced.");
    expect(text).toContain("Always allow example.com (project)");
    expect(text).toContain("Always allow example.com (global)");
    expect(text).toMatchSnapshot();
  });
});

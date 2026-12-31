import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PermissionCard } from "../src/components/transcript/PermissionCard.js";
import type { PendingPermission } from "../src/protocol/client.js";

function visibleText(req: PendingPermission): string {
  const html = renderToStaticMarkup(React.createElement(PermissionCard, { req, onDecide: () => {} }));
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
        rules: ["web_search(domain:html.duckduckgo.com)", "web_search(domain:www.bing.com)", "web_search(domain:google.serper.dev)"],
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
        filesystem: {
          strictReadModel: false,
          writableRootCount: 1,
          readableRootCount: 0,
          protectedSubpathCount: 0,
        },
        classifierActive: false,
        ignoringPersistedAllows: false,
        summary: ["Permission mode: auto-edit.", "Network proxy is best-effort."],
        warnings: ["Network allowlist is not OS-enforced."],
      },
    });
    expect(text).toContain("Ordinary workspace edits are automatic; shell, network, sensitive paths, and other risky effects still require approval.");
    expect(text).toContain("Workspace-write OS sandbox through seatbelt backend with partial enforcement; writes outside approved roots remain confined.");
    expect(text).toContain("Network uses a best-effort egress proxy; 1 host pattern allowed.");
    expect(text).toContain("Sandbox enforcement is partial.");
    expect(text).toContain("The network proxy is not OS-enforced; a raw socket can bypass cooperative proxy settings.");
    expect(text).toContain("Always allow example.com (project)");
    expect(text).toContain("Always allow example.com (global)");
    expect(text).toMatchSnapshot();
  });

  it("shows a sandbox-escalation badge instead of the raw escalate_sandbox flag", () => {
    const text = visibleText({
      requestId: "req-escalate-ui",
      sessionId: "s1",
      toolName: "bash",
      input: {
        command: "git -C ~/source/codex rev-parse HEAD",
        escalate_sandbox: true,
        justification: "read peer HEAD",
      },
      reason: "sandbox escalation needs approval",
      sandboxEscalation: true,
    });
    expect(text).toContain("Permission required");
    expect(text).toContain("Sandbox permission request");
    expect(text).toContain("git -C ~/source/codex rev-parse HEAD");
    expect(text).toContain("Always allow unsandboxed");
    expect(text).toContain("Allow once");
    expect(text).toContain("Deny");
    expect(text).not.toContain("escalate_sandbox");
    expect(text).not.toContain("⚠");
  });

  it("names the plugin that requested approval", () => {
    const text = visibleText({
      requestId: "req-plugin-ui",
      sessionId: "s1",
      toolName: "fmt_file",
      input: { path: "a.ts" },
      reason: "needs approval",
      pluginName: "fmt",
    });
    expect(text).toContain('Requested by plugin "fmt".');
  });

  it("renders the concrete escalation scope instead of full-host unsandboxed wording", () => {
    const base = {
      requestId: "req-scope-ui",
      sessionId: "s1",
      toolName: "bash",
      input: { command: "curl https://api.example.com/x", escalate_sandbox: true, justification: "fetch deps" },
      sandboxEscalation: true as const,
    };
    const network = visibleText({
      ...base,
      reason:
        "Tool bash will execute a shell command. SANDBOX ESCALATION: this command will retry with network access widened for api.example.com; filesystem writes stay confined to the sandbox. Reason: fetch deps",
      sandboxEscalationScope: { denialKind: "network", target: "api.example.com", network: true, hosts: ["api.example.com"] },
    });
    expect(network).toContain("Sandbox permission request");
    expect(network).toContain("network access widened for api.example.com");
    expect(network).toContain("filesystem writes stay confined");
    expect(network).toContain("Always allow network widening");
    expect(network).not.toContain("Always allow unsandboxed");
    expect(network).not.toMatch(/WITHOUT the OS sandbox|full host access/);

    const read = visibleText({
      ...base,
      reason:
        "Tool bash will execute a shell command. SANDBOX ESCALATION: this command will retry with host reads reopened; filesystem writes stay confined to the sandbox.",
      sandboxEscalationScope: { denialKind: "read", read: true },
    });
    expect(read).toContain("host reads reopened");
    expect(read).toContain("Always allow host reads");
    expect(read).not.toContain("Always allow unsandboxed");

    const write = visibleText({
      ...base,
      reason:
        "Tool bash will execute a shell command. SANDBOX ESCALATION: this command will retry with write access opened for /outside/out.txt, /outside; other writes stay confined to the sandbox.",
      sandboxEscalationScope: { denialKind: "write", target: "/outside/out.txt", paths: ["/outside/out.txt", "/outside"] },
    });
    expect(write).toContain("/outside/out.txt");
    expect(write).toContain("Always allow these writes");
    expect(write).not.toContain("Always allow unsandboxed");
  });

  it("identifies a browser action approval with its tool name and action heading", () => {
    const text = visibleText({
      requestId: "req-browser-click",
      sessionId: "s1",
      toolName: "browser_click",
      input: { tab: "tab_0a264853-76ae-4324-959b-79c5f0bdc7e6", ref: "e1421" },
      reason: 'click on submit control button "Add to cart" on www.amazon.com — form submission is never pre-approvable',
    });
    expect(text).toContain("Allow this browser action?");
    expect(text).not.toContain("Run these commands?");
    expect(text).toContain("Tool: browser_click");
    expect(text).toContain('click on submit control button "Add to cart" on www.amazon.com');
  });

  it("renders a unified preview with inline spans from the shared model", () => {
    const text = visibleText({
      requestId: "req-preview-ui",
      sessionId: "s1",
      toolName: "edit_file",
      input: { path: "src/a.ts" },
      reason: "needs approval",
      preview: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-const old = 1;\n+const new = 2;\n",
    });
    expect(text).toContain("const old = 1;");
    expect(text).toContain("const new = 2;");
    expect(text).toContain("Allow once");
    expect(text).toContain("Deny");
  });
});

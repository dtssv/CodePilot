// biome-ignore-all lint/suspicious/noControlCharactersInRegex: matching ANSI/control bytes is intentional
import { EventEmitter } from "node:events";
import { render } from "ink";
import React from "react";
import { describe, expect, it } from "vitest";
import { PermissionPrompt } from "../src/ui/PermissionPrompt.js";

function renderText(el: React.ReactElement): string {
  const out = Object.assign(new EventEmitter(), {
    columns: 100,
    rows: 60,
    isTTY: false,
    frames: [] as string[],
    write(chunk: string) {
      this.frames.push(chunk);
      return true;
    },
  });
  const app = render(el, {
    stdout: out as never,
    debug: true,
    patchConsole: false,
  });
  app.unmount();
  return (out.frames.at(-1) ?? "").replace(/\u001b\[[0-9;]*m/g, "");
}

describe("PermissionPrompt layout", () => {
  it.skipIf(!!process.env.CI)("describes a multi-host search grant as the whole listed fallback group", () => {
    const text = renderText(
      React.createElement(PermissionPrompt, {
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
        onDecide: () => {},
      }),
    );
    expect(text).toContain("Domains (project)");
    expect(text).toContain("Domains (global)");
    expect(text).toContain("has 2 backup hosts");
    expect(text).toContain("always covers all 3");
    expect(text).toContain("any other host still asks");
    expect(text).toContain("web_search(domain:google.serper.dev)");
  });
  it.skipIf(!!process.env.CI)("renders three primary buttons and the secondary hint line", () => {
    const text = renderText(
      React.createElement(PermissionPrompt, {
        toolName: "bash",
        input: { command: "rm -rf /tmp/x" },
        reason: "clean up",
        // A settleable ask: the server proposes the grant rules, so the
        // always buttons exist.
        alwaysProposal: { rules: ["bash(rm -rf /tmp/x)"], exact: true },
        onDecide: () => {},
      }),
    );
    expect(text).toContain("Allow once");
    expect(text).toContain("Always (project)");
    expect(text).toContain("Always (global)");
    expect(text).toContain("Deny");
    // secondary actions compressed into the hint line, not full rows
    expect(text).toContain("more:");
    expect(text).toContain("always this session");
    // six vertical option rows are gone: labels must not appear padded in a column
    expect(text).not.toContain("Deny w/ feedback  ");
  });
  it.skipIf(!!process.env.CI)("hides the always buttons when no grant can settle the ask", () => {
    const text = renderText(
      React.createElement(PermissionPrompt, {
        toolName: "bash",
        input: { command: "sh < script.sh" },
        reason: "indirect execution",
        // No alwaysProposal: hard floor / invisible payload — the buttons
        // must not render as a no-op.
        onDecide: () => {},
      }),
    );
    expect(text).toContain("Allow once");
    expect(text).not.toContain("Always (project)");
    expect(text).not.toContain("Always (global)");
    expect(text).not.toContain("Always this session");
    expect(text).toContain("Deny");
  });
  it.skipIf(!!process.env.CI)("names the rules the always grant will record", () => {
    const text = renderText(
      React.createElement(PermissionPrompt, {
        toolName: "bash",
        input: { command: "npm test --watch" },
        reason: "",
        alwaysProposal: {
          rules: ["bash(npm test --watch)"],
          exact: true,
          triggers: ["npm test --watch"],
        },
        onDecide: () => {},
      }),
    );
    // the hint for the always option names the exact coverage being granted
    expect(text).toContain("npm test --watch");
  });
  it.skipIf(!!process.env.CI)("shows the explain hint only when onExplain is provided", () => {
    const withExplain = renderText(
      React.createElement(PermissionPrompt, {
        toolName: "bash",
        input: { command: "ls" },
        reason: "",
        onDecide: () => {},
        onExplain: () => Promise.resolve("x"),
      }),
    );
    expect(withExplain).toContain("e explain");
    const without = renderText(
      React.createElement(PermissionPrompt, {
        toolName: "bash",
        input: { command: "ls" },
        reason: "",
        onDecide: () => {},
      }),
    );
    expect(without).not.toContain("e explain");
  });
  it.skipIf(!!process.env.CI)("renders the shared permission posture and warnings", () => {
    const text = renderText(
      React.createElement(PermissionPrompt, {
        toolName: "bash",
        input: { command: "curl https://example.com" },
        reason: "network access",
        profile: {
          permissionMode: "auto-edit",
          sandboxMode: "workspace-write",
          backend: "seatbelt",
          enforcement: "partial",
          missing: ["network-proxy-os-enforcement"],
          network: {
            mode: "proxy",
            allowCount: 1,
            enforcement: "best-effort",
          },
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
        onDecide: () => {},
      }),
    );
    expect(text).toContain("Ordinary workspace edits are automatic");
    expect(text).toContain("best-effort egress proxy");
    expect(text).toContain("network proxy is not OS-enforced");
  });

  it.skipIf(!!process.env.CI)("names the plugin that requested approval", () => {
    const text = renderText(
      React.createElement(PermissionPrompt, {
        toolName: "fmt_file",
        input: { path: "a.ts" },
        reason: "needs approval",
        pluginName: "fmt",
        onDecide: () => {},
      }),
    );
    expect(text).toContain('Requested by plugin "fmt".');
  });

  it.skipIf(!!process.env.CI)("renders an approval preview from the shared diff model", () => {
    const text = renderText(
      React.createElement(PermissionPrompt, {
        toolName: "edit_file",
        input: { path: "a.ts" },
        reason: "needs approval",
        preview: "--- a/a.ts\n+++ b/a.ts\n@@\n-foo bar\n+foo baz\n",
        onDecide: () => {},
      }),
    );
    expect(text).toContain("foo");
    expect(text).toContain("baz");
  });
});

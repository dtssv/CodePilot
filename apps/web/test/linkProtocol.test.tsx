// Two-layer evidence for external-link navigation. (1) The markdown link
// tokenizer only recognises http(s)/mailto in the first place — injected
// javascript:/data: never even parses into an anchor. (2) OAuth/marketplace
// URLs arrive from servers (a malicious MCP server picks its own authorization
// URL and the user is expected to click it), so safeExternalUrl is the choke
// point restricting those navigations to http(s).

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Markdown } from "../src/components/Markdown.js";
import { safeExternalUrl } from "../src/state/safeUrl.js";

function renderMd(text: string): string {
  return renderToStaticMarkup(React.createElement(Markdown, { text, final: true }));
}

describe("markdown link tokenizer allowlist", () => {
  it("never parses javascript:/data:/file: into anchors", () => {
    for (const v of [
      "[x](javascript:alert)",
      "[x](javascript:eval%28document.title%29)",
      "[x](data:text/html,hi)",
      "[x](file:///etc/passwd)",
      "[x](vbscript:x)",
    ]) {
      expect(renderMd(v), v).not.toMatch(/<a /);
    }
  });

  it("keeps http(s) and mailto live", () => {
    expect(renderMd("[x](https://example.com)")).toContain('href="https://example.com"');
    expect(renderMd("[x](mailto:a@b.c)")).toContain('href="mailto:a@b.c"');
    expect(renderMd("see https://example.com/x")).toContain('href="https://example.com/x"');
  });
});

describe("safeExternalUrl choke point", () => {
  it("passes http(s) urls through", () => {
    expect(safeExternalUrl("https://auth.example.com/x?y=1")).toBe("https://auth.example.com/x?y=1");
    expect(safeExternalUrl("http://localhost:8080/auth")).toBe("http://localhost:8080/auth");
  });

  it("rejects every non-http(s) scheme", () => {
    for (const v of [
      "javascript:alert(1)",
      "data:text/html,<script>1</script>",
      "file:///etc/passwd",
      "vbscript:x",
      "mailto:a@b.c",
      "custom-scheme://x",
    ]) {
      expect(safeExternalUrl(v), v).toBeNull();
    }
  });

  it("replicates browser whitespace/control stripping before matching", () => {
    // Browser URL parsing strips ASCII whitespace and control bytes first;
    // "java\tscript:" would otherwise slip past a naive prefix check.
    expect(safeExternalUrl("java\tscript:alert(1)")).toBeNull();
    expect(safeExternalUrl("  javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("\x00javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("  https://example.com  ")).toBe("https://example.com");
    expect(safeExternalUrl("\thttps://example.com")).toBe("https://example.com");
  });

  it("rejects scheme-confusion shapes", () => {
    expect(safeExternalUrl("https:javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("httpsx://evil")).toBeNull();
    expect(safeExternalUrl("HTTPS://example.com")).toBe("HTTPS://example.com");
    expect(safeExternalUrl("//evil.com/x")).toBeNull();
  });
});

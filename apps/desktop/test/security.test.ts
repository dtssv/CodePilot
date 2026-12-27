import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import {
  appNavigationAllowed,
  consumeWebviewLease,
  externalOpenUrl,
  hardenWebviewPreferences,
  webviewAttachAllowed,
  webviewNavigationAllowed,
  type WebviewPreferencesLike,
} from "../src/security.js";

describe("desktop security policy", () => {
  it("attaches only the known browser partitions", () => {
    expect(webviewAttachAllowed("codepilot-agent")).toBe(true);
    expect(webviewAttachAllowed("persist:codepilot-browser")).toBe(true);
    expect(webviewAttachAllowed("persist:evil")).toBe(false);
    expect(webviewAttachAllowed("codepilot-agent-evil")).toBe(false);
    expect(webviewAttachAllowed("Codepilot-Agent")).toBe(false);
    expect(webviewAttachAllowed("")).toBe(false);
    expect(webviewAttachAllowed(undefined)).toBe(false);
  });

  it("consumes one minted lease per attach and refuses a guest with none", () => {
    const pending = new Map<string, number>([["codepilot-agent", 1]]);
    expect(consumeWebviewLease(pending, "codepilot-agent")).toBe(true);
    expect(consumeWebviewLease(pending, "codepilot-agent")).toBe(false);
    expect(consumeWebviewLease(pending, "persist:evil")).toBe(false);
  });

  it("keeps leases partition-scoped and one-shot", () => {
    const pending = new Map<string, number>([
      ["codepilot-agent", 1],
      ["persist:codepilot-browser", 2],
    ]);
    expect(consumeWebviewLease(pending, "persist:codepilot-browser")).toBe(true);
    expect(consumeWebviewLease(pending, "codepilot-agent")).toBe(true);
    expect(consumeWebviewLease(pending, "codepilot-agent")).toBe(false);
    expect(consumeWebviewLease(pending, "persist:codepilot-browser")).toBe(true);
    expect(consumeWebviewLease(pending, "persist:codepilot-browser")).toBe(false);
  });

  it("strips attacker-controlled preload and privilege flags from webview preferences", () => {
    const prefs: WebviewPreferencesLike & { additionalArguments?: string[] } = {
      preload: "file:///tmp/evil-preload.js",
      nodeIntegration: true,
      nodeIntegrationInSubFrames: true,
      contextIsolation: false,
      sandbox: false,
      webSecurity: false,
      webviewTag: true,
      allowRunningInsecureContent: true,
      additionalArguments: ["--inspect=9229"],
    };
    hardenWebviewPreferences(prefs);
    expect(Object.hasOwn(prefs, "preload")).toBe(false);
    expect(prefs).toMatchObject({
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
    });
  });

  it("refuses local-file and script-scheme webview navigation", () => {
    expect(webviewNavigationAllowed("https://example.com/app")).toBe(true);
    expect(webviewNavigationAllowed("http://127.0.0.1:8080/")).toBe(true);
    expect(webviewNavigationAllowed("HTTPS://EXAMPLE.COM/")).toBe(true);
    expect(webviewNavigationAllowed("about:blank")).toBe(true);
    for (const url of [
      "file:///etc/passwd",
      "file:///Users/me/secret.txt",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "blob:https://example.com/abc",
      "vbscript:msgbox(1)",
      "chrome://settings",
      "devtools://devtools/bundled/inspector.html",
      "//evil.example/path",
      "about:srcdoc",
      "",
    ]) {
      expect(webviewNavigationAllowed(url), url).toBe(false);
    }
  });

  it("opens only http(s) URLs externally", () => {
    expect(externalOpenUrl("https://example.com")).toBe("https://example.com");
    expect(externalOpenUrl("http://example.com")).toBe("http://example.com");
    expect(externalOpenUrl("file:///etc/passwd")).toBeUndefined();
    expect(externalOpenUrl("javascript:alert(1)")).toBeUndefined();
    expect(externalOpenUrl("data:text/html,hi")).toBeUndefined();
    expect(externalOpenUrl("mailto:user@example.com")).toBeUndefined();
    expect(externalOpenUrl("//evil.example")).toBeUndefined();
  });

  it("allows navigation only inside the app web root", () => {
    const root = "/tmp/codepilot-web";
    expect(appNavigationAllowed(pathToFileURL(join(root, "index.html")).href, root)).toBe(true);
    expect(appNavigationAllowed(pathToFileURL(join(root, "assets", "app.js")).href, root)).toBe(true);
    expect(appNavigationAllowed(pathToFileURL("/tmp/other/index.html").href, root)).toBe(false);
    // Sibling shared-prefix directory must not pass a naive startsWith check.
    expect(appNavigationAllowed(pathToFileURL("/tmp/codepilot-web-evil/index.html").href, root)).toBe(false);
    expect(appNavigationAllowed("https://example.com", root)).toBe(false);
  });

  it("refuses file:// traversal, query smuggling, and malformed URLs outside the web root", () => {
    const root = "/tmp/codepilot-web";
    for (const url of [
      "file:///tmp/codepilot-web/../secret.txt",
      "file:///tmp/codepilot-web/%2e%2e/secret.txt",
      "file:///tmp/codepilot-web/..%2fsecret.txt",
      "file:///etc/passwd",
      "file://localhost/etc/passwd",
      "file://%zz",
      "file:///tmp/codepilot-web/../../etc/passwd",
      "https://example.com",
      "javascript:alert(1)",
    ]) {
      expect(appNavigationAllowed(url, root), url).toBe(false);
    }
  });
});

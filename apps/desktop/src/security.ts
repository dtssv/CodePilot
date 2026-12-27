/**
 * Desktop navigation and webview attach policy. Kept free of Electron so
 * the rules can be unit-tested without a packaged window.
 */

import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Partitions the window may host. The agent browser and the link panel are
 * the only guests; any other partition is refused. */
export const ALLOWED_WEBVIEW_PARTITIONS = new Set(["codepilot-agent", "persist:codepilot-browser"]);

export function webviewAttachAllowed(partition: string | undefined): boolean {
  return typeof partition === "string" && ALLOWED_WEBVIEW_PARTITIONS.has(partition);
}

/** A renderer must mint a lease immediately before creating a webview.
 * The attach consumes one lease for that partition; a guest with no lease
 * is refused even when the partition name is allowed. */
export function consumeWebviewLease(pending: Map<string, number>, partition: string | undefined): boolean {
  if (!webviewAttachAllowed(partition) || !partition) return false;
  const left = pending.get(partition) ?? 0;
  if (left <= 0) return false;
  pending.set(partition, left - 1);
  return true;
}

export interface WebviewPreferencesLike {
  preload?: unknown;
  nodeIntegration?: boolean;
  nodeIntegrationInSubFrames?: boolean;
  contextIsolation?: boolean;
  sandbox?: boolean;
  webSecurity?: boolean;
  webviewTag?: boolean;
  allowRunningInsecureContent?: boolean;
}

/** Strip renderer-supplied privilege flags and force secure defaults on every
 * attached guest, regardless of what attributes the webview element carried. */
export function hardenWebviewPreferences(preferences: WebviewPreferencesLike): void {
  delete preferences.preload;
  preferences.nodeIntegration = false;
  preferences.nodeIntegrationInSubFrames = false;
  preferences.contextIsolation = true;
  preferences.sandbox = true;
  preferences.webSecurity = true;
  preferences.webviewTag = false;
  preferences.allowRunningInsecureContent = false;
}

/** Guest navigation stays on the web: arbitrary local files and script/blob
 * URLs are refused before Chromium loads them. */
export function webviewNavigationAllowed(url: string): boolean {
  return /^https?:\/\//i.test(url) || url === "about:blank";
}

/** Only http(s) links leave the app for the system browser; local files and
 * script URLs never become OS opens. */
export function externalOpenUrl(url: string): string | undefined {
  return /^https?:\/\//i.test(url) ? url : undefined;
}

/** Navigation stays on the packaged UI. Other `file://` targets are refused. */
export function appNavigationAllowed(url: string, webRoot: string): boolean {
  if (!url.startsWith("file://")) return false;
  let path: string;
  try {
    path = fileURLToPath(url);
  } catch {
    return false;
  }
  const root = resolve(webRoot);
  const resolved = resolve(path);
  return resolved === root || resolved.startsWith(root + sep);
}

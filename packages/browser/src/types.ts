/** Contract types for the controlled-browser leaf. The backend interface is
 * the seam every host implementation (controlled Chromium, desktop webview)
 * satisfies; tools consume only this vocabulary, never a host-specific API. */

export interface BrowserCapabilities {
  network: boolean;
  console: boolean;
  upload: boolean;
  download: boolean;
  multiFrame: boolean;
  trace: boolean;
}

export interface BrowserTabState {
  tabId: string;
  url: string;
  title: string;
  generation: number;
}

export interface SnapshotNode {
  role: string;
  name: string;
  tag: string;
  /** Backend-opaque locator token, valid only within the snapshot's
   * generation. The model never sees it: the manager binds model-facing
   * refs (e-numbers) to these tokens when rendering the snapshot. */
  backendKey: string;
  depth: number;
  box?: { x: number; y: number; width: number; height: number };
  /** `<input type=…>` when the node is an input — the password heuristic reads
   * this, never the value. */
  inputType?: string;
  /** `<input autocomplete=…>` — payment fields are recognised here (cc-*). */
  autocomplete?: string;
  /** True for submit buttons/inputs — clicking one commits a form. */
  submitsForm?: boolean;
}

export interface BrowserSnapshot {
  tabId: string;
  generation: number;
  /** Raw extraction in document order. Ref binding, text rendering, and
   * truncation happen in the manager layer where the ref tables live. */
  nodes: SnapshotNode[];
}

export interface BrowserImage {
  /** Artifact-ready PNG bytes; the tool layer decides inline-vs-artifact. */
  bytes: Uint8Array;
  width: number;
  height: number;
}

export interface BrowserActionResult {
  tabId: string;
  generation: number;
  url: string;
}

export type BrowserActionError = "stale_ref" | "document_changed" | "no_such_ref" | "timeout" | "navigation_failed" | "unsupported";

/** A single console message or uncaught page error captured from a tab.
 * Entries accumulate per tab in a bounded ring and clear on navigation —
 * the old page's noise is never relevant to the page that replaced it. */
export interface BrowserConsoleEntry {
  kind: "console" | "pageerror";
  level: string;
  text: string;
  ts: number;
}

/** A network request/response summary. URLs carry redacted query values
 * (keys survive for debugging, secrets never do); headers are never captured
 * at all — the safest redaction is the one that never touches the data. */
export interface BrowserNetworkEntry {
  method: string;
  url: string;
  resourceType: string;
  status?: number | undefined;
  failure?: string | undefined;
  durationMs?: number | undefined;
  ts: number;
}

export interface BrowserDownloadEntry {
  /** Server-suggested filename — cosmetic only, never trusted as a path. */
  filename: string;
  /** Absolute path inside the session's controlled download directory.
   * Empty when the download failed. */
  path: string;
  sizeBytes: number;
  failure?: string | undefined;
  ts: number;
}

/** A plaintext cookie destined for the controlled browser's cookie store.
 * expires is unix seconds; 0 means a session cookie. */
export interface BrowserCookieInput {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  secure: boolean;
  httpOnly: boolean;
}

export interface BrowserBackend {
  kind: "playwright" | "desktop";
  capabilities(): BrowserCapabilities;
  openTab(input: { url?: string; active?: boolean }): Promise<BrowserTabState>;
  closeTab(tabId: string): Promise<void>;
  navigate(tabId: string, url: string): Promise<BrowserTabState>;
  snapshot(tabId: string, opts: { maxNodes: number }): Promise<BrowserSnapshot>;
  screenshot(tabId: string): Promise<BrowserImage>;
  click(tabId: string, ref: string): Promise<BrowserActionResult>;
  fill(tabId: string, ref: string, text: string): Promise<BrowserActionResult>;
  press(tabId: string, key: string): Promise<BrowserActionResult>;
  scroll(tabId: string, deltaX: number, deltaY: number): Promise<BrowserActionResult>;
  evaluate(tabId: string, source: string): Promise<unknown>;
  consoleEntries(tabId: string): Promise<BrowserConsoleEntry[]>;
  networkEntries(tabId: string): Promise<BrowserNetworkEntry[]>;
  /** Replace the file set of an `<input type=file>` element. In-page JS
   * cannot do this — the browser forbids it — which is exactly why uploads
   * are a per-backend privileged channel with validation outside the page. */
  upload(tabId: string, ref: string, paths: string[]): Promise<BrowserActionResult>;
  /** Downloads the page triggered, captured into the controlled directory.
   * Per-tab ring like console/network; clears on navigation. */
  downloadEntries(tabId: string): Promise<BrowserDownloadEntry[]>;
  /** Install cookies into the context-wide cookie store — login-state
   * import lands here, not on any tab. Returns the count the store accepted;
   * cookies it rejects (malformed, empty name) are skipped, never fatal. */
  addCookies(cookies: BrowserCookieInput[]): Promise<number>;
  /** Desktop backend can report that its host attachment was replaced or
   * disconnected, letting the manager discard the dead backend and re-acquire
   * from the current channel on the next operation. */
  isDetached?(): boolean;
  /** Begin recording a trace. Capture is context-wide by engine
   * construction — every tab shares the one recording — so the lifecycle
   * belongs to the backend, not a tab. */
  traceStart(): Promise<void>;
  /** Stop the recording and return the trace.zip bytes. */
  traceStop(): Promise<Uint8Array>;
  close(): Promise<void>;
}

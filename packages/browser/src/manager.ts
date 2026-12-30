import { BrowserError } from "./errors.js";
import { type RefNode, RefTable } from "./refs.js";
import { renderSnapshotText } from "./snapshot.js";
import type { BrowserActionResult, BrowserBackend, BrowserCookieInput, BrowserImage, BrowserSnapshot, BrowserTabState } from "./types.js";

export interface BrowserSessionManagerOptions {
  /** Lazy factory: the backend (and its browser process) is only acquired when
   * the first browser operation actually runs, so sessions that never touch a
   * browser cost nothing. */
  backendFactory: () => Promise<BrowserBackend> | BrowserBackend;
  /** Optional host-supplied login-state seed. The browser leaf deliberately
   * does not own secret-at-rest persistence; core injects the encrypted-jar
   * reader where that feature is composed. */
  seedCookies?: () => Promise<BrowserCookieInput[]>;
}

interface TabEntry {
  generation: number;
  url: string;
  refs: RefTable;
}

/** Per-session owner of browser state. The manager is the only layer that
 * knows both the ref tables and the live generation of each tab, so every
 * stateful action is validated here before reaching the backend — a stale ref
 * never becomes a click on the wrong document. */
export class BrowserSessionManager {
  private backend: BrowserBackend | undefined;
  private backendPromise: Promise<BrowserBackend> | undefined;
  private readonly tabs = new Map<string, TabEntry>();
  private closed = false;

  constructor(private readonly options: BrowserSessionManagerOptions) {}

  /** Drop a backend whose desktop attachment was replaced or disconnected.
   * The old host's tabs are gone, so a fresh backend (built against the live
   * channel) must be acquired on the next operation; keeping the dead runtime
   * would permanently wedge the session with "desktop browser host detached". */
  private resetDetachedBackend(): void {
    if (this.backend?.isDetached?.() !== true) return;
    this.backend = undefined;
    this.backendPromise = undefined;
    this.tabs.clear();
  }

  private async acquireBackend(): Promise<BrowserBackend> {
    if (this.closed) throw new BrowserError("unsupported", "browser session is closed");
    this.resetDetachedBackend();
    if (this.backend) return this.backend;
    if (!this.backendPromise) {
      this.backendPromise = Promise.resolve(this.options.backendFactory()).then(async (backend) => {
        this.backend = backend;
        // Seed imported login state exactly once per backend — the jar exists
        // only because the user ran an explicit import, which is the consent.
        // Failure degrades silently: seeding must never block browser use.
        try {
          const jar = (await this.options.seedCookies?.()) ?? [];
          if (jar.length > 0) await backend.addCookies(jar);
        } catch {
          /* seeding is best-effort */
        }
        return backend;
      });
    }
    return this.backendPromise;
  }

  private tab(tabId: string): TabEntry {
    this.resetDetachedBackend();
    const entry = this.tabs.get(tabId);
    if (!entry) throw new BrowserError("no_such_tab", `unknown browser tab ${tabId}`);
    return entry;
  }

  async openTab(input: { url?: string; active?: boolean }): Promise<BrowserTabState> {
    const backend = await this.acquireBackend();
    const state = await backend.openTab(input);
    this.tabs.set(state.tabId, {
      generation: state.generation,
      url: state.url,
      refs: new RefTable(),
    });
    return state;
  }

  /** Enumerate live tabs — the direct-control surface lists what the user
   * can switch to; the model flow tracks ids itself and never needs this. */
  listTabs(): Array<{ tabId: string; url: string }> {
    return [...this.tabs.entries()].map(([tabId, entry]) => ({
      tabId,
      url: entry.url,
    }));
  }

  async closeTab(tabId: string): Promise<void> {
    this.tab(tabId);
    this.tabs.delete(tabId);
    if (this.backend) await this.backend.closeTab(tabId);
  }

  async navigate(tabId: string, url: string): Promise<BrowserTabState> {
    const entry = this.tab(tabId);
    const backend = await this.acquireBackend();
    const state = await backend.navigate(tabId, url);
    entry.generation = state.generation;
    entry.url = state.url;
    return state;
  }

  /** Install plaintext cookies into the browser context — the login-state
   * import path. The store is context-wide, so no tab id belongs here. */
  async addCookies(cookies: import("./types.js").BrowserCookieInput[]): Promise<number> {
    const backend = await this.acquireBackend();
    return backend.addCookies(cookies);
  }

  /** Record the refs of a snapshot. Called by the snapshot machinery with the
   * nodes it extracted; the manager binds them to the tab's ref table so
   * later actions can be validated. */
  async noteSnapshotRefs(tabId: string, generation: number, nodes: RefNode[]): Promise<void> {
    const entry = this.tab(tabId);
    entry.refs.assign(generation, nodes);
  }

  /** Poll an in-page condition until it holds or the budget runs out.
   * Implemented here — not per-backend — because evaluate is already the
   * shared primitive every backend provides: one implementation serves
   * playwright and desktop uniformly. */
  async waitFor(
    tabId: string,
    condition: {
      selector?: string | undefined;
      text?: string | undefined;
      urlContains?: string | undefined;
      timeoutMs?: number | undefined;
      intervalMs?: number | undefined;
    },
  ): Promise<{ met: boolean }> {
    this.tab(tabId);
    const backend = await this.acquireBackend();
    const timeout = Math.min(condition.timeoutMs ?? 10_000, 60_000);
    const interval = Math.max(condition.intervalMs ?? 100, 20);
    const check = [
      condition.selector ? `(!!document.querySelector(${JSON.stringify(condition.selector)}))` : null,
      condition.text ? `(document.body && document.body.innerText.includes(${JSON.stringify(condition.text)}))` : null,
      condition.urlContains ? `location.href.includes(${JSON.stringify(condition.urlContains)})` : null,
    ]
      .filter(Boolean)
      .join(" && ");
    const deadline = Date.now() + timeout;
    for (;;) {
      let met = false;
      try {
        met = (await backend.evaluate(tabId, check)) === true;
      } catch {
        // mid-navigation evaluate failures are transient by nature — the
        // next poll sees either the new document or a still-standing old one
      }
      if (met) return { met: true };
      if (Date.now() >= deadline) return { met: false };
      await new Promise((r) => setTimeout(r, interval));
    }
  }

  /** Performance signals composed entirely from the in-page Performance API —
   * like waitFor, one implementation serves every backend because evaluate is
   * the shared primitive. Resource URLs carry redacted query values here too:
   * the page's performance entries are exactly where session tokens hide. */
  async performanceSummary(tabId: string): Promise<unknown> {
    this.tab(tabId);
    const backend = await this.acquireBackend();
    return backend.evaluate(
      tabId,
      `(() => {
        const redact = (raw) => {
          try {
            const u = new URL(raw);
            if (!u.search) return raw;
            const q = [...u.searchParams.keys()].map((k) => k + "=\u2022").join("&");
            return u.origin + u.pathname + "?" + q;
          } catch { return raw; }
        };
        const nav = performance.getEntriesByType("navigation")[0];
        const resources = performance.getEntriesByType("resource");
        const byType = {};
        let transfer = 0;
        for (const r of resources) {
          byType[r.initiatorType] = (byType[r.initiatorType] ?? 0) + 1;
          transfer += r.transferSize || 0;
        }
        const slowest = resources
          .slice()
          .sort((a, b) => b.duration - a.duration)
          .slice(0, 5)
          .map((r) => ({ name: redact(r.name), durationMs: Math.round(r.duration), type: r.initiatorType }));
        return {
          navigation: nav
            ? {
                type: nav.type,
                responseEndMs: Math.round(nav.responseEnd),
                domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd),
                loadMs: Math.round(nav.loadEventEnd),
                transferSize: nav.transferSize,
              }
            : null,
          paint: performance.getEntriesByType("paint").map((p) => ({ name: p.name, startTimeMs: Math.round(p.startTime) })),
          resources: { count: resources.length, byType, totalTransferSize: transfer, slowest },
          memory: performance.memory
            ? { usedJSHeapSize: performance.memory.usedJSHeapSize, jsHeapSizeLimit: performance.memory.jsHeapSizeLimit }
            : null,
        };
      })()`,
    );
  }

  async networkEntries(tabId: string) {
    this.tab(tabId);
    const backend = await this.acquireBackend();
    return backend.networkEntries(tabId);
  }

  /** Uploads validate the ref against the live generation exactly like a
   * click — acting on a stale file input is acting on the wrong page. */
  async upload(tabId: string, ref: string, paths: string[]): Promise<BrowserActionResult> {
    return this.action(tabId, ref, (backend, key) => backend.upload(tabId, key, paths));
  }

  async downloadEntries(tabId: string) {
    this.tab(tabId);
    const backend = await this.acquireBackend();
    return backend.downloadEntries(tabId);
  }

  /** Tracing is context-wide — no tab scoping, the recording covers every
   * tab the backend owns. */
  async traceStart() {
    const backend = await this.acquireBackend();
    return backend.traceStart();
  }

  async traceStop() {
    const backend = await this.acquireBackend();
    const zip = await backend.traceStop();
    return { zip, backendKind: backend.kind };
  }

  async consoleEntries(tabId: string) {
    this.tab(tabId);
    const backend = await this.acquireBackend();
    return backend.consoleEntries(tabId);
  }

  async snapshot(tabId: string, opts: { maxNodes: number }): Promise<BrowserSnapshot> {
    this.tab(tabId);
    const backend = await this.acquireBackend();
    return backend.snapshot(tabId, opts);
  }

  /** The cohesive snapshot operation: extract, bind model-facing refs into
   * the tab's table, render the tree text. Actions taken against the refs in
   * the returned text are validated against the same generation. */
  async snapshotTab(
    tabId: string,
    opts: { maxNodes: number; maxChars: number },
  ): Promise<{
    text: string;
    fullText: string;
    truncated: boolean;
    generation: number;
    url: string;
  }> {
    const entry = this.tab(tabId);
    const backend = await this.acquireBackend();
    const raw = await backend.snapshot(tabId, { maxNodes: opts.maxNodes });
    entry.generation = raw.generation;
    const records = entry.refs.assign(raw.generation, raw.nodes);
    const { text, fullText, truncated } = renderSnapshotText(raw.nodes, records, opts.maxChars);
    return {
      text,
      fullText,
      truncated,
      generation: raw.generation,
      url: entry.url,
    };
  }

  async screenshot(tabId: string): Promise<BrowserImage> {
    this.tab(tabId);
    const backend = await this.acquireBackend();
    return backend.screenshot(tabId);
  }

  /** Validate the ref against the tab's live generation before dispatching.
   * The generation the manager tracks comes from backend responses, so a
   * renderer-side navigation is reflected as soon as any backend call
   * returns — and the backend itself re-validates at execution time. */
  private async action(
    tabId: string,
    ref: string,
    run: (backend: BrowserBackend, backendKey: string) => Promise<BrowserActionResult>,
  ): Promise<BrowserActionResult> {
    const entry = this.tab(tabId);
    const resolved = entry.refs.resolve(ref, entry.generation);
    if (!resolved.ok) {
      throw new BrowserError(
        resolved.error,
        resolved.error === "stale_ref"
          ? `${ref} belongs to an earlier generation of this tab; take a fresh snapshot`
          : `${ref} does not exist in this tab; take a snapshot first`,
      );
    }
    const backend = await this.acquireBackend();
    const result = await run(backend, resolved.record.backendKey);
    entry.generation = result.generation;
    return result;
  }

  async click(tabId: string, ref: string): Promise<BrowserActionResult> {
    return this.action(tabId, ref, (backend, key) => backend.click(tabId, key));
  }

  async fill(tabId: string, ref: string, text: string): Promise<BrowserActionResult> {
    return this.action(tabId, ref, (backend, key) => backend.fill(tabId, key, text));
  }

  async press(tabId: string, key: string): Promise<BrowserActionResult> {
    const entry = this.tab(tabId);
    const backend = await this.acquireBackend();
    const result = await backend.press(tabId, key);
    entry.generation = result.generation;
    return result;
  }

  async scroll(tabId: string, deltaX: number, deltaY: number): Promise<BrowserActionResult> {
    const entry = this.tab(tabId);
    const backend = await this.acquireBackend();
    const result = await backend.scroll(tabId, deltaX, deltaY);
    entry.generation = result.generation;
    return result;
  }

  async evaluate(tabId: string, source: string): Promise<unknown> {
    this.tab(tabId);
    const backend = await this.acquireBackend();
    return backend.evaluate(tabId, source);
  }

  /** Pure read of a ref's recorded metadata for permission adjudication.
   * Returns undefined for unknown tabs/refs or generation mismatches — the
   * adjudicator treats absence as "no information", never as an error, and
   * execution-time validation stays the enforcement boundary. */
  inspectRef(tabId: string, ref: string): RefNode | undefined {
    this.resetDetachedBackend();
    const entry = this.tabs.get(tabId);
    if (!entry) return undefined;
    const resolved = entry.refs.resolve(ref, entry.generation);
    return resolved.ok ? resolved.record : undefined;
  }

  /** Pure read of a tab's last known URL for permission adjudication display. */
  inspectTab(tabId: string): { url: string } | undefined {
    this.resetDetachedBackend();
    const entry = this.tabs.get(tabId);
    return entry ? { url: entry.url } : undefined;
  }

  /** Session teardown: idempotent, and safe to call when no backend was ever
   * acquired (nothing to clean up). */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.tabs.clear();
    if (this.backend) await this.backend.close();
  }
}

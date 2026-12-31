// Browser host executor: the desktop-client half of the controlled-browser
// reverse channel. Commands arrive from the daemon (which drives a
// BrowserSessionManager + backend-desktop); this executor owns the webview
// elements that ARE the browser tabs and translates each command into the
// webview API surface the prototype validated. Pure translation — no policy
// here: every permission decision already happened daemon-side before a
// command was ever sent.

export interface WebviewLike {
  src: string;
  /** Inline style of the real DOM element; used to show only the active tab. */
  style?: { display: string } | undefined;
  executeJavaScript(source: string): Promise<unknown>;
  sendInputEvent(event: Record<string, unknown>): void;
  capturePage(): Promise<{ toPNG(): Uint8Array; getSize?: () => { width: number; height: number } }>;
  addEventListener(type: string, handler: (event?: unknown) => void): void;
  remove(): void;
  /** Present only in real Electron — the CDP bridge keys on it. */
  getWebContentsId?(): number;
}

/** Narrow CDP bridge the desktop main process exposes through the preload.
 * Network capture is impossible from the renderer alone — the debugger API
 * is main-process-only — so the bridge is the entire reason this capture can
 * exist. Plain-browser hosts have no bridge and simply capture nothing. */
export interface CdpBridge {
  attach(webcontentsId: number): Promise<boolean>;
  command(webcontentsId: number, method: string, params?: Record<string, unknown>): Promise<unknown>;
  onEvent(handler: (webcontentsId: number, method: string, params: unknown) => void): void;
}

/** Narrow screenshot bridge. NativeImage.toPNG() crashes a sandboxed renderer
 * holding a webview.capturePage() result, so the main process performs the
 * capture and returns base64 PNG bytes. */
export interface CaptureBridge {
  capturePage(webcontentsId: number): Promise<{ pngBase64: string; width?: number; height?: number } | null>;
}

/** Narrow download bridge the desktop main process exposes through the
 * preload. Capture is partition-scoped main-process machinery (Electron's
 * will-download), unreachable from the renderer — the bridge carries the
 * controlled directory down and the completed-entry summaries back up. */
export interface DownloadBridge {
  configure(dir: string): Promise<boolean>;
  onEvent(handler: (webcontentsId: number, entry: unknown) => void): void;
}

export interface FileBridge {
  /** Existence probe for upload paths — the daemon machine and the desktop
   * may not share a filesystem, so paths are verified locally before the
   * debugger is asked to read them. */
  probeFiles(paths: string[]): Promise<boolean[]>;
  /** Write byte-carrying upload payloads into a controlled staging file and
   * return its absolute path. The basename is preserved because the server
   * receiving the upload sees it as the file name. */
  stageFile(basename: string, bytesBase64: string): Promise<string>;
  /** Read a file's bytes as base64 — restricted main-side to the controlled
   * download directory, so capture outputs are the only files this can ever
   * serve. Null when absent or outside the boundary. */
  readFileBytes?(path: string): Promise<string | null>;
}

export interface BrowserHostDeps {
  /** Push a host event upstream (navigated/crashed/detached) — the daemon's
   * generation bookkeeping depends on these arriving exactly once. */
  pushEvent: (event: unknown) => void;
  /** Create a webview element. Production wires document.createElement +
   * attachment into the browser panel's container; tests substitute fakes. */
  webviewFactory: () => WebviewLike;
  cdpBridge?: CdpBridge;
  captureBridge?: CaptureBridge;
  downloadBridge?: DownloadBridge;
  fileBridge?: FileBridge;
}

export interface BrowserHost {
  execute(command: Record<string, unknown>): Promise<unknown>;
  /** Every live tab id — the attach handshake reports them so the daemon can
   * reconcile state after a reconnect. */
  tabs(): string[];
}

const NAMED_KEYS = new Set([
  "Enter",
  "Tab",
  "Escape",
  "Backspace",
  "Delete",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Space",
]);

/** Keys survive for debugging; every value is replaced uniformly — the same
 * redaction philosophy as the playwright backend, applied here BEFORE the
 * data ever crosses the reverse channel. */
function redactQueryValues(raw: string): string {
  try {
    const url = new URL(raw);
    if (!url.search) return raw;
    const redacted = [...url.searchParams.keys()].map((k) => `${k}=\u2022`).join("&");
    return `${url.origin}${url.pathname}?${redacted}`;
  } catch {
    return raw;
  }
}

class BrowserHostImpl implements BrowserHost {
  private readonly registry = new Map<string, WebviewLike>();
  private activeTabId: string | null = null;
  private readonly tabByWebcontentsId = new Map<number, string>();
  private readonly inflight = new Map<
    string,
    {
      method: string;
      url: string;
      type: string;
      start: number;
      status?: number;
    }
  >();

  constructor(private readonly deps: BrowserHostDeps) {
    // Completed download entries arrive from the main process keyed by the
    // initiating webcontents; demux to the owning tab exactly like network
    // events. Entries carry paths on this machine — the daemon reads them
    // directly whenever it shares the host.
    deps.downloadBridge?.onEvent((webcontentsId, entry) => {
      const tabId = this.tabByWebcontentsId.get(webcontentsId);
      if (!tabId) return;
      deps.pushEvent({ kind: "download", tabId, entry });
    });

    // One bridge subscription for the whole host, demultiplexed to the owning
    // tab by webcontents id. Only completed summaries go upstream — per-event
    // forwarding would flood the reverse channel at real page load rates.
    deps.cdpBridge?.onEvent((webcontentsId, method, params) => {
      const tabId = this.tabByWebcontentsId.get(webcontentsId);
      if (!tabId) return;
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === "Network.requestWillBeSent") {
        const request = (p.request ?? {}) as { url?: string; method?: string };
        this.inflight.set(`${webcontentsId}:${String(p.requestId)}`, {
          method: request.method ?? "GET",
          url: redactQueryValues(request.url ?? ""),
          type: String(p.type ?? "other").toLowerCase(),
          start: typeof p.timestamp === "number" ? p.timestamp : 0,
        });
        return;
      }
      if (method === "Network.responseReceived") {
        const entry = this.inflight.get(`${webcontentsId}:${String(p.requestId)}`);
        const response = (p.response ?? {}) as { status?: number };
        if (entry && typeof response.status === "number") entry.status = response.status;
        return;
      }
      if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
        const key = `${webcontentsId}:${String(p.requestId)}`;
        const entry = this.inflight.get(key);
        if (!entry) return;
        this.inflight.delete(key);
        const end = typeof p.timestamp === "number" ? p.timestamp : entry.start;
        deps.pushEvent({
          kind: "network",
          tabId,
          entry: {
            method: entry.method,
            url: entry.url,
            resourceType: entry.type,
            ...(entry.status !== undefined ? { status: entry.status } : {}),
            ...(method === "Network.loadingFailed" ? { failure: String(p.errorText ?? "failed") } : {}),
            durationMs: Math.max(0, Math.round((end - entry.start) * 1000)),
            ts: Date.now(),
          },
        });
      }
    });
  }

  tabs(): string[] {
    return [...this.registry.keys()];
  }

  /** Show one tab's webview and hide the rest so the visible panel always
   * matches the tab the daemon is actually operating on. */
  private setActiveTab(tabId: string | null): void {
    this.activeTabId = tabId;
    for (const [id, view] of this.registry) {
      if (!view.style) continue;
      view.style.display = id === tabId ? "flex" : "none";
    }
  }

  private requireTab(tabId: string): WebviewLike {
    const view = this.registry.get(tabId);
    if (!view) throw new Error(`unknown browser tab ${tabId}`);
    return view;
  }

  private wireEvents(tabId: string, view: WebviewLike): void {
    view.addEventListener("did-navigate", (event) => {
      const url = (event as { url?: string } | undefined)?.url ?? view.src;
      this.deps.pushEvent({ kind: "navigated", tabId, url });
    });
    view.addEventListener("did-navigate-in-page", (event) => {
      const url = (event as { url?: string } | undefined)?.url ?? view.src;
      this.deps.pushEvent({ kind: "navigated", tabId, url });
    });
    view.addEventListener("render-process-gone", () => {
      this.deps.pushEvent({ kind: "crashed", tabId });
    });
    view.addEventListener("destroyed", () => {
      if (this.registry.delete(tabId)) this.deps.pushEvent({ kind: "crashed", tabId });
    });
    // Chromium console level numbering: 0 verbose, 1 info, 2 warning, 3 error.
    // Uncaught exceptions surface as error-level messages with the engine's
    // "Uncaught" prefix — the only available signal distinguishing them from
    // console.error calls, so the pageerror flag is heuristic by construction.
    view.addEventListener("console-message", (event) => {
      const raw = event as { level?: number; message?: string } | undefined;
      const text = typeof raw?.message === "string" ? raw.message : "";
      if (!text) return;
      const level = raw?.level === 3 ? "error" : raw?.level === 2 ? "warning" : raw?.level === 0 ? "verbose" : "log";
      const uncaught = raw?.level === 3 && /^uncaught\b/i.test(text);
      this.deps.pushEvent({
        kind: "console",
        tabId,
        level,
        text,
        ...(uncaught ? { error: true } : {}),
      });
    });
  }

  private sendKey(view: WebviewLike, key: string): void {
    if (NAMED_KEYS.has(key) || key.length > 1) {
      const keyCode = key === "Space" ? " " : key;
      view.sendInputEvent({ type: "keyDown", keyCode });
      view.sendInputEvent({ type: "keyUp", keyCode });
      return;
    }
    view.sendInputEvent({ type: "char", keyCode: key });
  }

  private openTab(tabId: string, command: Record<string, unknown>): unknown {
    const view = this.deps.webviewFactory();
    this.registry.set(tabId, view);
    this.wireEvents(tabId, view);
    if ((this.deps.cdpBridge || this.deps.downloadBridge) && typeof view.getWebContentsId === "function") {
      // getWebContentsId throws before dom-ready — the guest does not
      // exist yet. Arming capture on dom-ready means the initial
      // document request can be missed (Network.enable lands mid-load);
      // every later navigation captures fully because the debugger
      // stays attached. One arm per tab, not per navigation. The
      // webcontents→tab mapping feeds both bridges' event demux, so it
      // is armed when either bridge exists.
      let armed = false;
      const arm = (): void => {
        if (armed) return;
        armed = true;
        try {
          const wcId = view.getWebContentsId!();
          if (typeof wcId === "number" && wcId > 0) {
            this.tabByWebcontentsId.set(wcId, tabId);
            if (this.deps.cdpBridge) {
              void this.deps.cdpBridge
                .attach(wcId)
                .then((ok) => (ok ? this.deps.cdpBridge!.command(wcId, "Network.enable") : undefined))
                .catch(() => {});
            }
          }
        } catch {
          // guest died before arming — capture simply never starts
        }
      };
      view.addEventListener("dom-ready", () => arm());
    }
    if (typeof command.url === "string") view.src = command.url;
    if (command.active !== false || this.activeTabId === null) {
      this.setActiveTab(tabId);
    } else if (view.style) {
      view.style.display = "none";
    }
    return { url: view.src, title: "" };
  }

  private async configureDownloads(command: Record<string, unknown>): Promise<unknown> {
    if (!this.deps.downloadBridge) {
      throw new Error("download capture is unsupported on this host — the desktop download bridge is unavailable");
    }
    const dir = command.dir;
    if (typeof dir !== "string" || dir.length === 0) {
      throw new Error("configureDownloads requires a dir string");
    }
    const ok = await this.deps.downloadBridge.configure(dir);
    if (!ok) throw new Error("the desktop main process refused the download directory");
    return null;
  }

  private async upload(tabId: string, command: Record<string, unknown>): Promise<unknown> {
    // The daemon marks the target input in-page first — in-page script
    // can select the element but can never set its files, which is
    // exactly why this step must go through the debugger. Paths are
    // read by the browser process on this machine: when the daemon is
    // remote the same path may not exist here, so existence is probed
    // first and missing files are either staged from byte payloads or
    // reported back for the daemon's retry round.
    const cdpBridge = this.deps.cdpBridge;
    const view = this.requireTab(tabId);
    if (!cdpBridge || typeof view.getWebContentsId !== "function") {
      throw new Error("file upload is unsupported on this host — the CDP bridge is unavailable");
    }
    const rawFiles = command.files;
    if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
      throw new Error("upload requires a non-empty files array of path strings");
    }
    const files = rawFiles.map((f) => (typeof f === "string" ? { path: f as string } : (f as { path?: string; bytesBase64?: string })));
    if (!files.every((f) => typeof f?.path === "string" && f.path.length > 0)) {
      throw new Error("upload requires a non-empty files array of path strings");
    }
    let wcId = 0;
    try {
      wcId = view.getWebContentsId();
    } catch {
      throw new Error("upload failed: the tab's guest is not ready");
    }
    // Existence probing decides between zero-copy paths and byte
    // staging. Without a file bridge the legacy passthrough is kept —
    // the debugger's own error stays the honest failure for absent
    // paths on hosts that never gained the bridge.
    let exists: boolean[];
    if (this.deps.fileBridge) {
      exists = await this.deps.fileBridge.probeFiles(files.map((f) => f.path as string));
    } else {
      exists = files.map(() => true);
    }
    const finalPaths: string[] = [];
    const missing: string[] = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i] as { path: string; bytesBase64?: string };
      if (exists[i]) {
        finalPaths.push(f.path);
      } else if (typeof f.bytesBase64 === "string" && this.deps.fileBridge) {
        const basename = f.path.split("/").pop() ?? "upload.bin";
        finalPaths.push(await this.deps.fileBridge.stageFile(basename, f.bytesBase64));
      } else {
        missing.push(f.path);
      }
    }
    if (missing.length > 0) {
      if (command.allowMissingResult === true) return { missing };
      throw new Error(`upload files are not present on this machine: ${missing.join(", ")} — the daemon may be remote; retry with byte transport`);
    }
    const doc = (await cdpBridge.command(wcId, "DOM.getDocument", {
      depth: 1,
    })) as {
      root?: { nodeId?: number };
    } | null;
    const rootId = doc?.root?.nodeId;
    if (!rootId) throw new Error("upload failed: the document root is unavailable");
    const found = (await cdpBridge.command(wcId, "DOM.querySelector", {
      nodeId: rootId,
      selector: "[data-cp-upload-target]",
    })) as { nodeId?: number } | null;
    const nodeId = found?.nodeId;
    if (!nodeId) {
      throw new Error("the marked file input was not found in the document; take a fresh snapshot");
    }
    await cdpBridge.command(wcId, "DOM.setFileInputFiles", {
      files: finalPaths,
      nodeId,
    });
    return null;
  }

  private async readFileBytes(command: Record<string, unknown>): Promise<unknown> {
    // Byte serving for remote download pull — narrow by construction:
    // the bridge answers only inside the controlled download dir, so
    // this command can never exfiltrate arbitrary host files.
    const fileBridge = this.deps.fileBridge;
    if (!fileBridge || typeof fileBridge.readFileBytes !== "function") {
      throw new Error("file byte serving is unsupported on this host — the file bridge is unavailable");
    }
    if (typeof command.path !== "string" || command.path.length === 0) {
      throw new Error("readFileBytes requires a path string");
    }
    const bytesBase64 = await fileBridge.readFileBytes(command.path);
    return {
      bytesBase64: typeof bytesBase64 === "string" ? bytesBase64 : null,
    };
  }

  private async capture(tabId: string): Promise<unknown> {
    const view = this.requireTab(tabId);
    if (typeof view.getWebContentsId === "function") {
      if (!this.deps.captureBridge) {
        throw new Error("screenshot capture is unsupported on this host — the desktop capture bridge is unavailable");
      }
      let wcId: number;
      try {
        wcId = view.getWebContentsId();
      } catch {
        throw new Error("the tab's guest is not ready; wait for the page to load and retry");
      }
      const outcome = await this.deps.captureBridge.capturePage(wcId);
      if (!outcome?.pngBase64) throw new Error("the desktop host returned no capture");
      return outcome;
    }
    // Fake / non-Electron hosts only; a real sandboxed webview must take the
    // main-process bridge path above because NativeImage.toPNG() there crashes
    // the renderer.
    const image = await view.capturePage();
    const png = image.toPNG();
    let binary = "";
    const step = 0x8000;
    for (let i = 0; i < png.length; i += step) {
      binary += String.fromCharCode(...png.subarray(i, i + step));
    }
    const size = typeof image.getSize === "function" ? image.getSize() : undefined;
    return {
      pngBase64: btoa(binary),
      ...(size && size.width > 0 && size.height > 0 ? { width: size.width, height: size.height } : {}),
    };
  }

  private async setCookies(command: Record<string, unknown>): Promise<unknown> {
    // Network.setCookie is per-target in CDP, but every target shares
    // the partition's one cookie store — writing through each live tab
    // is belt-and-suspenders for hosts whose tabs span partitions, and
    // idempotent for the common single-partition case.
    const cdpBridge = this.deps.cdpBridge;
    if (!cdpBridge) {
      throw new Error("cookie installation is unsupported on this host — the CDP bridge is unavailable");
    }
    const cookies = Array.isArray(command.cookies) ? (command.cookies as Array<Record<string, unknown>>) : [];
    let accepted = 0;
    const ids = [...this.registry.values()].map((view) => view.getWebContentsId?.()).filter((id): id is number => typeof id === "number");
    if (ids.length === 0) return { accepted: 0 };
    for (const cookie of cookies) {
      const params: Record<string, unknown> = {
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path || "/",
        secure: cookie.secure === true,
        httpOnly: cookie.httpOnly === true,
      };
      if (typeof cookie.expires === "number" && cookie.expires > 0) params.expires = cookie.expires;
      try {
        await cdpBridge.command(ids[0]!, "Network.enable", {});
        await cdpBridge.command(ids[0]!, "Network.setCookie", params);
        accepted += 1;
      } catch {
        // Rejected by the store — counted implicitly by omission.
      }
    }
    return { accepted };
  }

  async execute(command: Record<string, unknown>): Promise<unknown> {
    const kind = command.kind as string;
    const tabId = command.tabId as string;
    // Any tab-targeted command is the page the agent is acting on: bring that
    // tab to the foreground so the visible panel follows the work.
    if (kind !== "openTab" && kind !== "closeTab" && typeof tabId === "string" && this.registry.has(tabId)) {
      this.setActiveTab(tabId);
    }
    switch (kind) {
      case "openTab":
        return this.openTab(tabId, command);
      case "closeTab": {
        const view = this.requireTab(tabId);
        view.remove();
        if (view.style) view.style.display = "none";
        this.registry.delete(tabId);
        if (this.activeTabId === tabId) {
          const next = [...this.registry.keys()].at(-1) ?? null;
          this.setActiveTab(next);
        }
        return null;
      }
      case "navigate": {
        const view = this.requireTab(tabId);
        view.src = command.url as string;
        return { url: view.src, title: "" };
      }
      case "configureDownloads":
        return this.configureDownloads(command);
      case "evaluate":
        return this.requireTab(tabId).executeJavaScript(command.source as string);
      case "click": {
        const view = this.requireTab(tabId);
        const x = command.x as number;
        const y = command.y as number;
        view.sendInputEvent({
          type: "mouseDown",
          x,
          y,
          button: "left",
          clickCount: 1,
        });
        view.sendInputEvent({
          type: "mouseUp",
          x,
          y,
          button: "left",
          clickCount: 1,
        });
        return null;
      }
      case "key":
        this.sendKey(this.requireTab(tabId), command.key as string);
        return null;
      case "wheel":
        this.requireTab(tabId).sendInputEvent({
          type: "mouseWheel",
          deltaX: command.deltaX ?? 0,
          deltaY: command.deltaY ?? 0,
        });
        return null;
      case "upload":
        return this.upload(tabId, command);
      case "readFileBytes":
        return this.readFileBytes(command);
      case "capture":
        return this.capture(tabId);
      case "setCookies":
        return this.setCookies(command);
      case "closeBackend":
        for (const view of this.registry.values()) view.remove();
        this.registry.clear();
        this.activeTabId = null;
        this.deps.pushEvent({ kind: "detached" });
        return null;
      default:
        throw new Error(`unknown browser host command ${kind}`);
    }
  }
}

export function createBrowserHost(deps: BrowserHostDeps): BrowserHost {
  return new BrowserHostImpl(deps);
}

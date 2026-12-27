import { existsSync, mkdtempSync } from "node:fs";
import { mkdir, readFile, rm, stat, unlink } from "node:fs/promises";
import { homedir, platform, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { privateDestinationGate } from "@codepilot/workspace/netLookup.js";
import { BrowserError } from "./errors.js";
import { extractInPage, focusInPage, locateInPage, writeInPage } from "./pagePrimitives.js";
import type { BrowserActionResult, BrowserBackend, BrowserCapabilities, BrowserImage, BrowserSnapshot, BrowserTabState, SnapshotNode } from "./types.js";

export interface BrowserExecutableOptions {
  executablePath?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

/** Browser binary resolution order: explicit configuration, environment,
 * well-known system browser paths, then the user's existing Playwright cache.
 * Never downloads a browser implicitly — a missing binary is a configuration
 * error with actionable guidance, not a multi-hundred-megabyte surprise. */
export function resolveBrowserExecutable(options: BrowserExecutableOptions): string | undefined {
  const explicit = options.executablePath ?? options.env?.CODEPILOT_BROWSER_EXECUTABLE;
  if (explicit && existsSync(explicit)) return explicit;
  const os = platform();
  const candidates: string[] = [];
  if (os === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else if (os === "linux") {
    candidates.push("/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge");
  } else if (os === "win32") {
    const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    for (const root of [programFiles, programFilesX86]) {
      candidates.push(join(root, "Google\\Chrome\\Application\\chrome.exe"), join(root, "Microsoft\\Edge\\Application\\msedge.exe"));
    }
  }
  const cacheRoot =
    os === "darwin"
      ? join(homedir(), "Library", "Caches", "ms-playwright")
      : os === "win32"
        ? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "ms-playwright")
        : join(homedir(), ".cache", "ms-playwright");
  candidates.push(join(cacheRoot, "chromium", "chrome-linux", "chrome"));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

interface TabRuntime {
  page: import("playwright-core").Page;
  generation: number;
  url: string;
  title: string;
  console: import("./types.js").BrowserConsoleEntry[];
  network: import("./types.js").BrowserNetworkEntry[];
  downloads: import("./types.js").BrowserDownloadEntry[];
}

export interface PlaywrightBackendOptions {
  executablePath: string;
  headless?: boolean | undefined;
  actionTimeoutMs?: number | undefined;
  navigationTimeoutMs?: number | undefined;
  /** Where captured downloads land. Defaults to a fresh session-scoped temp
   * directory — never the user's own Downloads folder. */
  downloadDir?: string | undefined;
  /** Unpacked extension directories. Chromium loads extensions only in a
   * persistent context, so configuring any switches the launch shape — and
   * extensions require a headed browser (Chromium ignores them headless). */
  extensions?: string[] | undefined;
  /** When false (default), every HTTP(S) request is resolved and refused if
   * the answer lands in private/link-local/metadata space — including a later
   * DNS flip after the tool-level preflight. */
  allowLocal?: boolean | undefined;
}

interface PlaywrightRuntime {
  browser: import("playwright-core").Browser | undefined;
  context: import("playwright-core").BrowserContext;
  downloadDir: string;
  navigationTimeout: number;
  tabs: Map<string, TabRuntime>;
  counter: number;
  closed: boolean;
  tracing: boolean;
}

const CONSOLE_RING_CAP = 500;
const NETWORK_RING_CAP = 500;

/** Keys survive for debugging; every value is replaced uniformly — partial
 * redaction heuristics always end up leaking the one key nobody listed. */
function redactQueryValues(raw: string): string {
  try {
    const url = new URL(raw);
    if (!url.search) return raw;
    const redacted = [...url.searchParams.keys()].map((k) => `${k}=•`).join("&");
    return `${url.origin}${url.pathname}?${redacted}`;
  } catch {
    return raw;
  }
}

function requireTab(runtime: PlaywrightRuntime, tabId: string): TabRuntime {
  const tab = runtime.tabs.get(tabId);
  if (!tab) throw new BrowserError("no_such_tab", `unknown browser tab ${tabId}`);
  return tab;
}

function trackGeneration(tab: TabRuntime): void {
  tab.page.on("framenavigated", (frame) => {
    if (frame === tab.page.mainFrame()) {
      tab.generation += 1;
      tab.url = frame.url();
      tab.console.length = 0;
      tab.network.length = 0;
      tab.downloads.length = 0;
    }
  });
  tab.page.on("crash", () => {
    tab.generation += 1;
  });
  tab.page.on("close", () => {
    tab.generation += 1;
  });
}

function stateOf(tabId: string, tab: TabRuntime): BrowserTabState {
  return { tabId, url: tab.url, title: tab.title, generation: tab.generation };
}

function resultOf(tabId: string, tab: TabRuntime): BrowserActionResult {
  return { tabId, generation: tab.generation, url: tab.url };
}

async function locate(tab: TabRuntime, backendKey: string): Promise<{ x: number; y: number }> {
  const box = await tab.page.evaluate(locateInPage, backendKey);
  if (!box.found) {
    throw new BrowserError("document_changed", "the element no longer exists in the current document; take a fresh snapshot");
  }
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

function createPlaywrightTabMethods(
  runtime: PlaywrightRuntime,
): Pick<BrowserBackend, "kind" | "capabilities" | "openTab" | "closeTab" | "navigate" | "snapshot" | "screenshot"> {
  return {
    kind: "playwright",

    capabilities(): BrowserCapabilities {
      return {
        network: true,
        console: true,
        upload: true,
        download: true,
        multiFrame: false,
        trace: true,
      };
    },

    async openTab(input: { url?: string; active?: boolean }): Promise<BrowserTabState> {
      if (runtime.closed) throw new BrowserError("unsupported", "backend is closed");
      runtime.counter += 1;
      const tabId = `tab_${crypto.randomUUID()}`;
      const page = await runtime.context.newPage();
      const tab: TabRuntime = {
        page,
        generation: 1,
        url: "about:blank",
        title: "",
        console: [],
        network: [],
        downloads: [],
      };
      // Console capture must attach before the initial navigation — the first
      // page's script output is exactly what a debugging agent asks about.
      tab.page.on("console", (message) => {
        if (tab.console.length >= CONSOLE_RING_CAP) tab.console.shift();
        tab.console.push({
          kind: "console",
          level: message.type(),
          text: message.text(),
          ts: Date.now(),
        });
      });
      tab.page.on("pageerror", (error) => {
        if (tab.console.length >= CONSOLE_RING_CAP) tab.console.shift();
        tab.console.push({
          kind: "pageerror",
          level: "error",
          text: error.message,
          ts: Date.now(),
        });
      });
      tab.page.on("download", (download) => {
        void (async () => {
          const suggested =
            download
              .suggestedFilename()
              .replace(/[^\w.\- ]/g, "_")
              .slice(0, 100) || "download.bin";
          const dest = join(runtime.downloadDir, `${crypto.randomUUID().slice(0, 8)}-${basename(suggested)}`);
          const push = (entry: import("./types.js").BrowserDownloadEntry) => {
            if (tab.downloads.length >= 50) tab.downloads.shift();
            tab.downloads.push(entry);
          };
          try {
            await download.saveAs(dest);
            const st = await stat(dest);
            if (st.size > 100 * 1024 * 1024) {
              await unlink(dest).catch(() => {});
              push({
                filename: suggested,
                path: "",
                sizeBytes: 0,
                failure: "exceeds the 100MB cap and was deleted",
                ts: Date.now(),
              });
            } else {
              push({
                filename: suggested,
                path: dest,
                sizeBytes: st.size,
                ts: Date.now(),
              });
            }
          } catch (cause) {
            push({
              filename: suggested,
              path: "",
              sizeBytes: 0,
              failure: (cause as Error).message,
              ts: Date.now(),
            });
          }
        })().catch(() => {});
      });
      tab.page.on("requestfinished", (request) => {
        void (async () => {
          const response = await request.response();
          const timing = request.timing();
          if (tab.network.length >= NETWORK_RING_CAP) tab.network.shift();
          tab.network.push({
            method: request.method(),
            url: redactQueryValues(request.url()),
            resourceType: request.resourceType(),
            status: response?.status(),
            durationMs: timing ? Math.max(0, Math.round(timing.responseEnd)) : undefined,
            ts: Date.now(),
          });
        })().catch(() => {});
      });
      tab.page.on("requestfailed", (request) => {
        if (tab.network.length >= NETWORK_RING_CAP) tab.network.shift();
        tab.network.push({
          method: request.method(),
          url: redactQueryValues(request.url()),
          resourceType: request.resourceType(),
          failure: request.failure()?.errorText ?? "failed",
          ts: Date.now(),
        });
      });
      if (input.url) {
        try {
          await page.goto(input.url, { timeout: runtime.navigationTimeout });
        } catch (cause) {
          await page.close().catch(() => {});
          throw new BrowserError("navigation_failed", `navigation to ${input.url} failed: ${(cause as Error).message}`);
        }
        tab.url = page.url();
      }
      // Generation counts document replacements the caller could observe; the
      // initial load is the document the first generation refers to, so
      // tracking starts only once the tab is handed out.
      trackGeneration(tab);
      runtime.tabs.set(tabId, tab);
      try {
        tab.title = await page.title();
      } catch {
        tab.title = "";
      }
      return stateOf(tabId, tab);
    },

    async closeTab(tabId: string): Promise<void> {
      const tab = requireTab(runtime, tabId);
      runtime.tabs.delete(tabId);
      await tab.page.close().catch(() => {});
    },

    async navigate(tabId: string, url: string): Promise<BrowserTabState> {
      const tab = requireTab(runtime, tabId);
      try {
        await tab.page.goto(url, { timeout: runtime.navigationTimeout });
      } catch (cause) {
        throw new BrowserError("navigation_failed", `navigation to ${url} failed: ${(cause as Error).message}`);
      }
      tab.url = tab.page.url();
      try {
        tab.title = await tab.page.title();
      } catch {
        tab.title = "";
      }
      return stateOf(tabId, tab);
    },

    async snapshot(tabId: string, opts: { maxNodes: number }): Promise<BrowserSnapshot> {
      const tab = requireTab(runtime, tabId);
      let raw: Awaited<ReturnType<typeof extractInPage>>;
      try {
        raw = await tab.page.evaluate(extractInPage, opts.maxNodes);
      } catch (cause) {
        throw new BrowserError("document_changed", `snapshot extraction failed: ${(cause as Error).message}`);
      }
      const nodes: SnapshotNode[] = raw.map((node) => ({ ...node }));
      return { tabId, generation: tab.generation, nodes };
    },

    async screenshot(tabId: string): Promise<BrowserImage> {
      const tab = requireTab(runtime, tabId);
      const buffer = await tab.page.screenshot({ type: "png" });
      const viewport = tab.page.viewportSize() ?? { width: 0, height: 0 };
      return {
        bytes: new Uint8Array(buffer),
        width: viewport.width,
        height: viewport.height,
      };
    },
  };
}

function createPlaywrightActionMethods(
  runtime: PlaywrightRuntime,
): Pick<BrowserBackend, "click" | "fill" | "press" | "scroll" | "evaluate" | "consoleEntries" | "networkEntries" | "upload"> {
  return {
    async click(tabId: string, backendKey: string): Promise<BrowserActionResult> {
      const tab = requireTab(runtime, tabId);
      const point = await locate(tab, backendKey);
      await tab.page.mouse.click(point.x, point.y);
      return resultOf(tabId, tab);
    },

    async fill(tabId: string, backendKey: string, text: string): Promise<BrowserActionResult> {
      const tab = requireTab(runtime, tabId);
      const focused = await tab.page.evaluate(focusInPage, backendKey);
      if (!focused) {
        throw new BrowserError("document_changed", "the element no longer exists in the current document; take a fresh snapshot");
      }
      const editable = await tab.page.evaluate(writeInPage, {
        backendKey,
        text,
      });
      if (!editable) {
        throw new BrowserError("document_changed", "the element no longer accepts input; take a fresh snapshot");
      }
      return resultOf(tabId, tab);
    },

    async press(tabId: string, key: string): Promise<BrowserActionResult> {
      const tab = requireTab(runtime, tabId);
      await tab.page.keyboard.press(key);
      return resultOf(tabId, tab);
    },

    async scroll(tabId: string, deltaX: number, deltaY: number): Promise<BrowserActionResult> {
      const tab = requireTab(runtime, tabId);
      await tab.page.mouse.wheel(deltaX, deltaY);
      return resultOf(tabId, tab);
    },

    async evaluate(tabId: string, source: string): Promise<unknown> {
      const tab = requireTab(runtime, tabId);
      return tab.page.evaluate(source);
    },

    async consoleEntries(tabId: string) {
      const tab = requireTab(runtime, tabId);
      return [...tab.console];
    },
    async networkEntries(tabId: string) {
      const tab = requireTab(runtime, tabId);
      return [...tab.network];
    },

    async upload(tabId: string, backendKey: string, paths: string[]): Promise<BrowserActionResult> {
      const tab = requireTab(runtime, tabId);
      const validated: string[] = [];
      for (const raw of paths.slice(0, 10)) {
        const abs = resolve(raw);
        const st = await stat(abs).catch(() => null);
        if (!st?.isFile()) throw new Error(`not a readable file: ${raw}`);
        if (st.size > 100 * 1024 * 1024) throw new Error(`exceeds the 100MB upload cap: ${raw}`);
        validated.push(abs);
      }
      if (validated.length === 0) throw new Error("upload requires at least one file path");
      const marked = await tab.page.evaluate((key) => {
        const w = window as unknown as { __cpRefs?: Record<string, Element> };
        const el = w.__cpRefs?.[key];
        if (!el || !el.isConnected) return "missing";
        if (!(el instanceof HTMLInputElement) || el.type !== "file") return "not-file";
        el.setAttribute("data-cp-upload-target", "");
        return "ok";
      }, backendKey);
      if (marked === "missing") {
        throw new BrowserError("document_changed", "the element no longer exists in the current document; take a fresh snapshot");
      }
      if (marked !== "ok") {
        throw new Error("the referenced element is not a file input");
      }
      try {
        await tab.page.locator("[data-cp-upload-target]").setInputFiles(validated);
      } finally {
        await tab.page
          .evaluate(() => {
            document.querySelector("[data-cp-upload-target]")?.removeAttribute("data-cp-upload-target");
          })
          .catch(() => {});
      }
      return resultOf(tabId, tab);
    },
  };
}

function createPlaywrightMiscMethods(
  runtime: PlaywrightRuntime,
): Pick<BrowserBackend, "addCookies" | "traceStart" | "traceStop" | "downloadEntries" | "close"> {
  return {
    async addCookies(cookies: import("./types.js").BrowserCookieInput[]): Promise<number> {
      // Per-cookie isolation: one malformed entry must not sink the batch —
      // playwright's own addCookies is all-or-nothing, so drive it one at a
      // time and count what the store actually accepted.
      let accepted = 0;
      for (const cookie of cookies) {
        if (!cookie.name || !cookie.domain) continue;
        try {
          await runtime.context.addCookies([
            {
              name: cookie.name,
              value: cookie.value,
              domain: cookie.domain,
              path: cookie.path || "/",
              expires: cookie.expires > 0 ? cookie.expires : -1,
              secure: cookie.secure,
              httpOnly: cookie.httpOnly,
            },
          ]);
          accepted += 1;
        } catch {
          // Rejected by the store — counted implicitly by omission.
        }
      }
      return accepted;
    },

    async traceStart(): Promise<void> {
      if (runtime.tracing) throw new Error("a trace recording is already active; stop it before starting another");
      // Snapshots + screenshots are the forensic payload; sources bloat the
      // archive with page text the snapshot plane already covers.
      await runtime.context.tracing.start({
        screenshots: true,
        snapshots: true,
      });
      runtime.tracing = true;
    },

    async traceStop(): Promise<Uint8Array> {
      if (!runtime.tracing) throw new Error("no trace recording is active — call traceStart first");
      const dir = mkdtempSync(join(tmpdir(), "cp-trace-"));
      const dest = join(dir, "trace.zip");
      try {
        await runtime.context.tracing.stop({ path: dest });
      } finally {
        // A failed stop leaves the recorder in an unknown state — either way
        // the next start must be allowed to try rather than wedging forever.
        runtime.tracing = false;
      }
      try {
        return new Uint8Array(await readFile(dest));
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    },

    async downloadEntries(tabId: string) {
      const tab = requireTab(runtime, tabId);
      return [...tab.downloads];
    },
    async close(): Promise<void> {
      if (runtime.closed) return;
      runtime.closed = true;
      runtime.tabs.clear();
      await (runtime.browser ? runtime.browser.close() : runtime.context.close()).catch(() => {});
    },
  };
}

export async function createPlaywrightBackend(options: PlaywrightBackendOptions): Promise<BrowserBackend> {
  const { chromium } = await import("playwright-core");
  const extensions = options.extensions ?? [];
  let browser: import("playwright-core").Browser | undefined;
  let context: import("playwright-core").BrowserContext;
  if (extensions.length > 0) {
    // Persistent context is the only launch shape Chromium accepts extension
    // loading flags for, and extensions are ignored in headless mode entirely
    // — force headed here rather than silently shipping a featureless run.
    const profileDir = mkdtempSync(join(tmpdir(), "codepilot-ext-profile-"));
    context = await chromium.launchPersistentContext(profileDir, {
      executablePath: options.executablePath,
      headless: false,
      acceptDownloads: true,
      args: [`--disable-extensions-except=${extensions.join(",")}`, `--load-extension=${extensions.join(",")}`],
    });
  } else {
    browser = await chromium.launch({
      executablePath: options.executablePath,
      headless: options.headless ?? true,
    });
    context = await browser.newContext({ acceptDownloads: true });
  }
  /** Controlled download directory: session-scoped, never the user's own
   * ~/Downloads — browser-written bytes stay inside the channel the agent
   * can account for. */
  const downloadDir = options.downloadDir ?? mkdtempSync(join(tmpdir(), "codepilot-dl-"));
  await mkdir(downloadDir, { recursive: true });
  const actionTimeout = options.actionTimeoutMs ?? 10_000;
  const navigationTimeout = options.navigationTimeoutMs ?? 15_000;
  context.setDefaultTimeout(actionTimeout);
  context.setDefaultNavigationTimeout(navigationTimeout);
  const allowLocal = options.allowLocal === true;
  await context.route("**/*", async (route) => {
    const url = route.request().url();
    if (url.startsWith("http://") || url.startsWith("https://")) {
      const refusal = await privateDestinationGate(url, allowLocal);
      if (refusal) {
        await route.abort("blockedbyclient");
        return;
      }
    }
    await route.continue();
  });
  const runtime: PlaywrightRuntime = {
    browser,
    context,
    downloadDir,
    navigationTimeout,
    tabs: new Map(),
    counter: 0,
    closed: false,
    tracing: false,
  };
  return {
    ...createPlaywrightTabMethods(runtime),
    ...createPlaywrightActionMethods(runtime),
    ...createPlaywrightMiscMethods(runtime),
  };
}

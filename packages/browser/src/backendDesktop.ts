// Desktop-host backend: the BrowserBackend implementation for a browser that
// lives in the desktop client. Every operation is a command across the
// injected channel (the reverse-RPC transport of the serving layer); every
// in-page primitive is serialized as source because the host evaluates with
// executeJavaScript — the same functions the playwright backend passes as
// closures, shared verbatim from pagePrimitives.

import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { privateDestinationGate } from "@codepilot/workspace/netLookup.js";
import { BrowserError } from "./errors.js";
import { extractInPage, focusInPage, locateInPage, writeInPage } from "./pagePrimitives.js";
import { zipStore } from "./traceArchive.js";
import type {
  BrowserActionResult,
  BrowserBackend,
  BrowserCapabilities,
  BrowserDownloadEntry,
  BrowserImage,
  BrowserSnapshot,
  BrowserTabState,
  SnapshotNode,
} from "./types.js";

export interface DesktopBackendChannel {
  /** Round-trip a command to the attached host. Transport concerns (framing,
   * correlation, attachment security) belong to the channel's owner. */
  send(command: Record<string, unknown>): Promise<unknown>;
  /** Host-pushed events: navigation/crash/detach drive generation bookkeeping. */
  onEvent(handler: (event: DesktopHostEvent) => void): void;
}

export type DesktopHostEvent =
  | { kind: "navigated"; tabId: string; url: string }
  | { kind: "crashed"; tabId: string }
  | {
      kind: "console";
      tabId: string;
      level: string;
      text: string;
      error?: boolean;
    }
  | {
      kind: "network";
      tabId: string;
      /** Already redacted host-side — values never cross the channel. */
      entry: import("./types.js").BrowserNetworkEntry;
    }
  | {
      kind: "download";
      tabId: string;
      /** The path is host-local: correct when the daemon shares the machine,
       * honest coordinates for manual retrieval when it does not. */
      entry: import("./types.js").BrowserDownloadEntry;
    }
  | { kind: "detached" };

export interface DesktopBackendOptions {
  channel: DesktopBackendChannel;
  /** Where captured downloads land. Defaults to a fresh session-scoped temp
   * directory — never the user's own Downloads folder. The directory lives
   * on the desktop host's machine; same-machine daemons read it directly. */
  downloadDir?: string;
  allowLocal?: boolean;
}

interface TabRuntime {
  generation: number;
  url: string;
  title: string;
  console: import("./types.js").BrowserConsoleEntry[];
  network: import("./types.js").BrowserNetworkEntry[];
  downloads: import("./types.js").BrowserDownloadEntry[];
  /** URL of a navigate command whose generation bump has already been applied
   * locally; the matching host event must not bump a second time. */
  pendingNavigatedUrl: string | null;
}

// Trace recording: the desktop realization of the forensic contract. The
// playwright backend produces its own trace.zip; here the archive is built
// from the machinery this backend actually has — a timeline of actions, a
// snapshot+screenshot state capture after each, passive navigation events,
// and the network/console rings, spooled to disk as they happen and zipped
// on stop. Captures serialize through one chain so passive and action-driven
// captures never interleave corruptly; capture failures degrade the entry,
// never the action under observation.
interface TraceRuntime {
  spoolDir: string;
  seq: number;
  stateIndex: number;
  startedAt: number;
  captureChain: Promise<void>;
}

interface DesktopRuntime {
  channel: DesktopBackendChannel;
  allowLocal: boolean;
  downloadDir: string;
  tabs: Map<string, TabRuntime>;
  detached: boolean;
  closeSent: boolean;
  // Downloads are partition-wide capture on the host — the controlled dir is
  // configured once, lazily, before the first tab. A host without the bridge
  // refuses and capture simply never starts, the same honest degradation the
  // network plane accepts on plain-browser hosts.
  downloadsConfigured: "pending" | "ok" | "refused";
  trace: TraceRuntime | null;
}

/** Serialize a page primitive plus its argument payload into one self-invoking
 * source string. The functions are pure and closure-free by construction, so
 * their source is their transport. */
function invokeSource(fn: (...args: never[]) => unknown, args: unknown[]): string {
  return `(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(",")})`;
}

/** In-page upload marking, serialized verbatim into the host — it must stay
 * closure-free: the host evaluates source, nothing of this module exists in
 * the page. Marking is all script may do; setting the files is the debugger
 * step that follows, which is exactly why uploads are a privileged channel. */
function markUploadTargetInPage(key: string): string {
  const w = window as unknown as { __cpRefs?: Record<string, Element> };
  const el = w.__cpRefs?.[key];
  if (!el || !el.isConnected) return "missing";
  if (!(el instanceof HTMLInputElement) || el.type !== "file") return "not-file";
  el.setAttribute("data-cp-upload-target", "");
  return "ok";
}

function unmarkUploadTargetInPage(): void {
  document.querySelector("[data-cp-upload-target]")?.removeAttribute("data-cp-upload-target");
}

const CONSOLE_RING_CAP = 500;
// Forensic completeness argues for a larger extraction budget than the
// interactive snapshot default — the archive is read after the fact, where
// a truncated tree is evidence permanently lost.
const TRACE_SNAPSHOT_MAX_NODES = 2000;

async function refusePrivateUrl(runtime: DesktopRuntime, url: string | undefined): Promise<void> {
  if (!url || url === "about:blank") return;
  const refusal = await privateDestinationGate(url, runtime.allowLocal);
  if (refusal) throw new BrowserError("navigation_failed", refusal);
}

async function ensureDownloadsConfigured(runtime: DesktopRuntime): Promise<void> {
  if (runtime.downloadsConfigured !== "pending") return;
  try {
    await runtime.channel.send({
      kind: "configureDownloads",
      dir: runtime.downloadDir,
    });
    runtime.downloadsConfigured = "ok";
  } catch {
    runtime.downloadsConfigured = "refused";
  }
}

function requireTab(runtime: DesktopRuntime, tabId: string): TabRuntime {
  if (runtime.detached) throw new BrowserError("unsupported", "the desktop browser host detached; the tabs are gone");
  const tab = runtime.tabs.get(tabId);
  if (!tab) throw new BrowserError("no_such_tab", `unknown browser tab ${tabId}`);
  return tab;
}

function stateOf(tabId: string, tab: TabRuntime): BrowserTabState {
  return { tabId, url: tab.url, title: tab.title, generation: tab.generation };
}

function resultOf(tabId: string, tab: TabRuntime): BrowserActionResult {
  return { tabId, generation: tab.generation, url: tab.url };
}

async function evaluateRaw(runtime: DesktopRuntime, tabId: string, source: string): Promise<unknown> {
  return runtime.channel.send({ kind: "evaluate", tabId, source });
}

async function snapshotImpl(runtime: DesktopRuntime, tabId: string, maxNodes: number): Promise<BrowserSnapshot> {
  const tab = requireTab(runtime, tabId);
  const source = invokeSource(extractInPage as never, [maxNodes]);
  const raw = (await evaluateRaw(runtime, tabId, source)) as SnapshotNode[] | null;
  if (!Array.isArray(raw)) {
    throw new BrowserError("document_changed", "snapshot extraction failed in the desktop host; take a fresh snapshot");
  }
  return { tabId, generation: tab.generation, nodes: raw };
}

/** Read the PNG IHDR dimensions when a host only returns raw bytes. */
function pngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (signature.some((value, index) => bytes[index] !== value)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

async function screenshotImpl(runtime: DesktopRuntime, tabId: string): Promise<BrowserImage> {
  requireTab(runtime, tabId);
  const outcome = (await runtime.channel.send({ kind: "capture", tabId })) as {
    pngBase64?: string;
    width?: number;
    height?: number;
  } | null;
  if (!outcome?.pngBase64) {
    throw new BrowserError("unsupported", "the desktop host returned no capture");
  }
  const bytes = new Uint8Array(Buffer.from(outcome.pngBase64, "base64"));
  const parsed = pngDimensions(bytes);
  const width = outcome.width && outcome.width > 0 ? outcome.width : (parsed?.width ?? 0);
  const height = outcome.height && outcome.height > 0 ? outcome.height : (parsed?.height ?? 0);
  return { bytes, width, height };
}

function resetDocumentState(tab: TabRuntime, url: string): void {
  tab.url = url;
  tab.console.length = 0;
  tab.network.length = 0;
  tab.downloads.length = 0;
}

function appendTraceLine(runtime: DesktopRuntime, entry: Record<string, unknown>): void {
  const trace = runtime.trace;
  if (!trace) return;
  entry.seq = trace.seq++;
  appendFileSync(join(trace.spoolDir, "timeline.jsonl"), `${JSON.stringify(entry)}\n`);
}

async function captureStateEntry(runtime: DesktopRuntime, tabId: string, trigger: string): Promise<Record<string, unknown> | null> {
  if (!runtime.trace) return null;
  const idx = runtime.trace.stateIndex++;
  const tab = runtime.tabs.get(tabId);
  const entry: Record<string, unknown> = {
    type: "state",
    ts: Date.now(),
    trigger,
    tabId,
    url: tab?.url,
    generation: tab?.generation,
  };
  const stem = `states/${String(idx).padStart(4, "0")}`;
  const errors: string[] = [];
  const [snap, shot] = await Promise.allSettled([snapshotImpl(runtime, tabId, TRACE_SNAPSHOT_MAX_NODES), screenshotImpl(runtime, tabId)]);
  const trace = runtime.trace;
  if (!trace) return null;
  if (snap.status === "fulfilled") {
    const file = `${stem}.snapshot.json`;
    writeFileSync(
      join(trace.spoolDir, file),
      JSON.stringify({
        tabId,
        generation: snap.value.generation,
        url: tab?.url,
        capturedAt: Date.now(),
        nodes: snap.value.nodes,
      }),
    );
    entry.snapshotFile = file;
  } else {
    errors.push(`snapshot: ${snap.reason instanceof Error ? snap.reason.message : String(snap.reason)}`);
  }
  if (shot.status === "fulfilled") {
    const file = `${stem}.screenshot.png`;
    writeFileSync(join(trace.spoolDir, file), Buffer.from(shot.value.bytes));
    entry.screenshotFile = file;
  } else {
    errors.push(`screenshot: ${shot.reason instanceof Error ? shot.reason.message : String(shot.reason)}`);
  }
  if (errors.length > 0) entry.captureError = errors.join("; ");
  return entry;
}

function enqueueCapture(runtime: DesktopRuntime, tabId: string, trigger: string): Promise<Record<string, unknown> | null> {
  const trace = runtime.trace;
  if (!trace) return Promise.resolve(null);
  const run = trace.captureChain.then(() => captureStateEntry(runtime, tabId, trigger));
  trace.captureChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Wrap a mutation with the forensic record: the action line, then the state
 * the action produced. The capture target resolves after the body runs
 * because openTab only learns its tabId inside the body. */
async function tracedMutation<T>(
  runtime: DesktopRuntime,
  action: string,
  detail: Record<string, unknown>,
  captureTabId: string | null | (() => string | null),
  fn: () => Promise<T>,
): Promise<T> {
  if (!runtime.trace) return fn();
  const ts = Date.now();
  let outcome: T | undefined;
  let errorValue: unknown;
  let actionError: string | undefined;
  let threw = false;
  try {
    outcome = await fn();
  } catch (err) {
    threw = true;
    errorValue = err;
    actionError = err instanceof Error ? err.message : String(err);
  }
  const resolvedTabId = typeof captureTabId === "function" ? captureTabId() : captureTabId;
  const stateEntry = resolvedTabId && runtime.tabs.has(resolvedTabId) ? await enqueueCapture(runtime, resolvedTabId, threw ? "action-error" : "action") : null;
  const entry: Record<string, unknown> = {
    type: "action",
    ts,
    action,
    detail,
    durationMs: Date.now() - ts,
  };
  if (actionError) entry.error = actionError;
  appendTraceLine(runtime, entry);
  if (stateEntry) appendTraceLine(runtime, stateEntry);
  if (threw) throw errorValue;
  return outcome as T;
}

function handleDownloadEvent(runtime: DesktopRuntime, tab: TabRuntime, eventEntry: BrowserDownloadEntry): void {
  // Completed-entry summaries only — no generation impact. The entry
  // path is host-local: co-located deployments use it zero-copy; a
  // remote daemon pulls the bytes across the channel and rewrites the
  // path to the daemon-local copy, so the agent's file reads work in
  // every topology. Over-cap remotes keep the host coordinates with an
  // honest annotation rather than pretending the file is here.
  const entry = { ...eventEntry };
  const pushEntry = (final: typeof entry): void => {
    if (tab.downloads.length >= 50) tab.downloads.shift();
    tab.downloads.push(final);
  };
  if (!entry.path || entry.failure) {
    pushEntry(entry);
    return;
  }
  const generationAtEvent = tab.generation;
  const pushIfCurrent = (final: typeof entry): void => {
    // A pull resolving after navigation would resurrect an entry the
    // clear already removed — the ring mirrors the current document.
    if (tab.generation === generationAtEvent) pushEntry(final);
  };
  void (async () => {
    const present = await stat(entry.path)
      .then((st) => st.isFile())
      .catch(() => false);
    if (present) {
      pushIfCurrent(entry);
      return;
    }
    const PULL_CAP = 20 * 1024 * 1024; // base64 4/3 expansion must stay inside the 32MB wire ceiling
    if (entry.sizeBytes > PULL_CAP) {
      pushIfCurrent({
        ...entry,
        failure: `the file is on the desktop machine and exceeds the 20MB transport cap — retrieve it from the desktop host directly: ${entry.path}`,
      });
      return;
    }
    try {
      const answer = (await runtime.channel.send({
        kind: "readFileBytes",
        path: entry.path,
      })) as { bytesBase64?: string | null } | null;
      if (!answer || typeof answer.bytesBase64 !== "string") {
        pushIfCurrent({
          ...entry,
          failure: `the file could not be read back from the desktop machine: ${entry.path}`,
        });
        return;
      }
      const bytes = Buffer.from(answer.bytesBase64, "base64");
      const safe = entry.filename.replace(/[^\w.\- ]/g, "_").slice(0, 100) || "download.bin";
      const dest = join(runtime.downloadDir, `${randomUUID().slice(0, 8)}-${safe}`);
      writeFileSync(dest, bytes);
      pushIfCurrent({ ...entry, path: dest });
    } catch {
      pushIfCurrent({
        ...entry,
        failure: `the file could not be pulled from the desktop machine: ${entry.path}`,
      });
    }
  })();
}

function registerDesktopEvents(runtime: DesktopRuntime): void {
  runtime.channel.onEvent((event) => {
    if (event.kind === "detached") {
      runtime.detached = true;
      for (const tab of runtime.tabs.values()) tab.generation += 1;
      return;
    }
    const tab = runtime.tabs.get(event.tabId);
    if (!tab) return;
    if (event.kind === "console") {
      // Console noise is not a document replacement — no generation bump.
      if (tab.console.length >= CONSOLE_RING_CAP) tab.console.shift();
      tab.console.push({
        kind: event.error ? "pageerror" : "console",
        level: event.level,
        text: event.text,
        ts: Date.now(),
      });
      return;
    }
    if (event.kind === "network") {
      // Same reasoning as console: traffic noise is not a document replacement.
      if (tab.network.length >= CONSOLE_RING_CAP) tab.network.shift();
      tab.network.push(event.entry);
      return;
    }
    if (event.kind === "download") {
      handleDownloadEvent(runtime, tab, event.entry);
      return;
    }
    if (event.kind === "navigated" && tab.pendingNavigatedUrl !== null && event.url === tab.pendingNavigatedUrl) {
      // The navigate command already bumped the generation and cleared the
      // rings; the host's echo for that same document is bookkeeping only.
      tab.pendingNavigatedUrl = null;
      resetDocumentState(tab, event.url);
      return;
    }
    tab.generation += 1;
    if (event.kind === "navigated") {
      tab.pendingNavigatedUrl = null;
      resetDocumentState(tab, event.url);
      void refusePrivateUrl(runtime, event.url).catch(() => {
        runtime.tabs.delete(event.tabId);
        void runtime.channel.send({ kind: "closeTab", tabId: event.tabId }).catch(() => undefined);
      });
      if (runtime.trace) {
        // Passive navigation — the user driving the visible browser, or the
        // page navigating itself. The action spine never sees these, so the
        // timeline records them with a queued state capture of their own.
        appendTraceLine(runtime, {
          type: "navigated",
          ts: Date.now(),
          tabId: event.tabId,
          url: event.url,
        });
        const tabIdAtEvent = event.tabId;
        void enqueueCapture(runtime, tabIdAtEvent, "navigated").then((entry) => {
          if (entry && runtime.trace) appendTraceLine(runtime, entry);
        });
      }
    }
  });
}

function createDesktopTabMethods(
  runtime: DesktopRuntime,
): Pick<BrowserBackend, "kind" | "capabilities" | "openTab" | "closeTab" | "navigate" | "snapshot" | "screenshot"> {
  return {
    kind: "desktop",

    capabilities(): BrowserCapabilities {
      // Uploads run through the host's CDP bridge and downloads through the
      // partition-scoped capture — a plain-browser host without the bridges
      // fails honestly at the command boundary. Multi-frame extraction stays
      // out of scope.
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
      let createdId: string | null = null;
      return tracedMutation(
        runtime,
        "openTab",
        { url: input.url },
        () => createdId,
        async () => {
          if (runtime.detached) throw new BrowserError("unsupported", "the desktop browser host is detached");
          await refusePrivateUrl(runtime, input.url);
          await ensureDownloadsConfigured(runtime);
          const tabId = `tab_${crypto.randomUUID()}`;
          const outcome = (await runtime.channel.send({
            kind: "openTab",
            tabId,
            url: input.url,
            active: input.active ?? true,
          })) as {
            url?: string;
            title?: string;
          } | null;
          const tab: TabRuntime = {
            generation: 1,
            url: outcome?.url ?? input.url ?? "about:blank",
            title: outcome?.title ?? "",
            console: [],
            network: [],
            downloads: [],
            pendingNavigatedUrl: null,
          };
          runtime.tabs.set(tabId, tab);
          createdId = tabId;
          return stateOf(tabId, tab);
        },
      );
    },

    async closeTab(tabId: string): Promise<void> {
      return tracedMutation(runtime, "closeTab", { tabId }, null, async () => {
        requireTab(runtime, tabId);
        runtime.tabs.delete(tabId);
        await runtime.channel.send({ kind: "closeTab", tabId });
      });
    },

    async navigate(tabId: string, url: string): Promise<BrowserTabState> {
      return tracedMutation(runtime, "navigate", { url }, tabId, async () => {
        const tab = requireTab(runtime, tabId);
        await refusePrivateUrl(runtime, url);
        const before = tab.generation;
        tab.pendingNavigatedUrl = null;
        const outcome = (await runtime.channel.send({
          kind: "navigate",
          tabId,
          url,
        })) as { url?: string; title?: string } | null;
        const targetUrl = outcome?.url ?? url;
        tab.title = outcome?.title ?? tab.title;
        if (tab.generation === before) {
          // The host event has not arrived yet; the command itself is the
          // navigation contract boundary, so the new generation is observable
          // before navigate() resolves.
          tab.generation += 1;
          resetDocumentState(tab, targetUrl);
          tab.pendingNavigatedUrl = targetUrl;
        } else {
          tab.url = targetUrl;
          tab.pendingNavigatedUrl = null;
        }
        return stateOf(tabId, tab);
      });
    },

    async snapshot(tabId: string, opts: { maxNodes: number }): Promise<BrowserSnapshot> {
      return snapshotImpl(runtime, tabId, opts.maxNodes);
    },

    async screenshot(tabId: string): Promise<BrowserImage> {
      return screenshotImpl(runtime, tabId);
    },
  };
}

function createDesktopInteractionMethods(runtime: DesktopRuntime): Pick<BrowserBackend, "click" | "fill" | "press" | "scroll" | "evaluate" | "upload"> {
  return {
    async click(tabId: string, backendKey: string): Promise<BrowserActionResult> {
      return tracedMutation(runtime, "click", { backendKey }, tabId, async () => {
        const tab = requireTab(runtime, tabId);
        const box = (await evaluateRaw(runtime, tabId, invokeSource(locateInPage as never, [backendKey]))) as {
          found: boolean;
          x: number;
          y: number;
          width: number;
          height: number;
        } | null;
        if (!box?.found) {
          throw new BrowserError("document_changed", "the element no longer exists in the current document; take a fresh snapshot");
        }
        await runtime.channel.send({
          kind: "click",
          tabId,
          x: Math.round(box.x + box.width / 2),
          y: Math.round(box.y + box.height / 2),
        });
        return resultOf(tabId, tab);
      });
    },

    async fill(tabId: string, backendKey: string, text: string): Promise<BrowserActionResult> {
      return tracedMutation(runtime, "fill", { backendKey, text }, tabId, async () => {
        const tab = requireTab(runtime, tabId);
        const focused = await evaluateRaw(runtime, tabId, invokeSource(focusInPage as never, [backendKey]));
        if (focused !== true) {
          throw new BrowserError("document_changed", "the element no longer exists in the current document; take a fresh snapshot");
        }
        const written = await evaluateRaw(runtime, tabId, invokeSource(writeInPage as never, [{ backendKey, text }]));
        if (written !== true) {
          throw new BrowserError("document_changed", "the element no longer accepts input; take a fresh snapshot");
        }
        return resultOf(tabId, tab);
      });
    },

    async press(tabId: string, key: string): Promise<BrowserActionResult> {
      return tracedMutation(runtime, "press", { key }, tabId, async () => {
        const tab = requireTab(runtime, tabId);
        await runtime.channel.send({ kind: "key", tabId, key });
        return resultOf(tabId, tab);
      });
    },

    async scroll(tabId: string, deltaX: number, deltaY: number): Promise<BrowserActionResult> {
      return tracedMutation(runtime, "scroll", { deltaX, deltaY }, tabId, async () => {
        const tab = requireTab(runtime, tabId);
        await runtime.channel.send({ kind: "wheel", tabId, deltaX, deltaY });
        return resultOf(tabId, tab);
      });
    },

    async evaluate(tabId: string, source: string): Promise<unknown> {
      return tracedMutation(runtime, "evaluate", { source }, tabId, async () => {
        requireTab(runtime, tabId);
        return evaluateRaw(runtime, tabId, source);
      });
    },

    async upload(tabId: string, backendKey: string, paths: string[]): Promise<BrowserActionResult> {
      return tracedMutation(runtime, "upload", { backendKey, paths }, tabId, async () => {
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
        const marked = (await evaluateRaw(runtime, tabId, invokeSource(markUploadTargetInPage as never, [backendKey]))) as string | null;
        if (marked === "missing") {
          throw new BrowserError("document_changed", "the element no longer exists in the current document; take a fresh snapshot");
        }
        if (marked !== "ok") {
          throw new Error("the referenced element is not a file input");
        }
        try {
          // Two rounds: the first carries paths only — co-located daemons pay
          // zero copy and zero transport. Files the host reports missing are
          // re-sent with inline bytes, capped because base64 over the wire is
          // the transport cost the path round exists to avoid.
          const INLINE_FILE_CAP = 20 * 1024 * 1024;
          // base64 expands 4/3 and the websocket ceiling is 32MB — 20MB of
          // payload stays safely inside it with envelope slack.
          const INLINE_TOTAL_CAP = 20 * 1024 * 1024;
          const first = (await runtime.channel.send({
            kind: "upload",
            tabId,
            files: validated.map((p) => ({ path: p })),
            allowMissingResult: true,
          })) as { missing?: string[] } | null;
          const missing = Array.isArray(first?.missing) ? first.missing : [];
          if (missing.length > 0) {
            const sizes = new Map<string, number>();
            for (const p of validated) {
              const st = await stat(p).catch(() => null);
              sizes.set(p, st?.size ?? 0);
            }
            let total = 0;
            for (const p of missing) {
              const size = sizes.get(p) ?? 0;
              total += size;
              if (size > INLINE_FILE_CAP) {
                throw new Error(
                  `not present on the desktop machine and exceeds the 20MB inline transport cap: ${p} — place the file on the desktop host or use a smaller file`,
                );
              }
            }
            if (total > INLINE_TOTAL_CAP) {
              throw new Error(`missing upload files total ${total} bytes, beyond the 20MB inline transport cap — place the files on the desktop host`);
            }
            const withBytes = await Promise.all(
              validated.map(async (p) =>
                missing.includes(p)
                  ? {
                      path: p,
                      bytesBase64: (await readFile(p)).toString("base64"),
                    }
                  : { path: p },
              ),
            );
            const second = (await runtime.channel.send({
              kind: "upload",
              tabId,
              files: withBytes,
              allowMissingResult: true,
            })) as {
              missing?: string[];
            } | null;
            if (Array.isArray(second?.missing) && second.missing.length > 0) {
              throw new Error(`upload files could not be staged on the desktop machine: ${second.missing.join(", ")}`);
            }
          }
        } finally {
          await evaluateRaw(runtime, tabId, invokeSource(unmarkUploadTargetInPage as never, [])).catch(() => {});
        }
        return resultOf(tabId, tab);
      });
    },
  };
}

function createDesktopTraceMethods(
  runtime: DesktopRuntime,
): Pick<BrowserBackend, "addCookies" | "traceStart" | "traceStop" | "downloadEntries" | "networkEntries" | "consoleEntries" | "close"> {
  return {
    async addCookies(cookies: import("./types.js").BrowserCookieInput[]): Promise<number> {
      const outcome = (await runtime.channel.send({
        kind: "setCookies",
        cookies,
      })) as { accepted?: number } | null;
      return typeof outcome?.accepted === "number" ? outcome.accepted : 0;
    },

    async traceStart(): Promise<void> {
      if (runtime.trace) throw new Error("a trace recording is already active; stop it before starting another");
      const spoolDir = mkdtempSync(join(tmpdir(), "cp-dtrace-"));
      mkdirSync(join(spoolDir, "states"), { recursive: true });
      writeFileSync(join(spoolDir, "timeline.jsonl"), "");
      runtime.trace = {
        spoolDir,
        seq: 0,
        stateIndex: 0,
        startedAt: Date.now(),
        captureChain: Promise.resolve(),
      };
      // Baseline: the state of every tab already open when recording starts —
      // the reference point the first action's post-state diffs against.
      for (const tabId of runtime.tabs.keys()) {
        const entry = await enqueueCapture(runtime, tabId, "start");
        if (entry) appendTraceLine(runtime, entry);
      }
    },

    async traceStop(): Promise<Uint8Array> {
      if (!runtime.trace) throw new Error("no trace recording is active — call traceStart first");
      const finished = runtime.trace;
      // Reset before finalizing: a failure mid-archive must never wedge the
      // recorder — the next start has to be possible either way.
      runtime.trace = null;
      try {
        await finished.captureChain;
        const lines: string[] = [];
        for (const [tabId, tab] of runtime.tabs) {
          for (const entry of tab.network) lines.push(JSON.stringify({ tabId, ...entry }));
        }
        writeFileSync(join(finished.spoolDir, "network.jsonl"), lines.length > 0 ? `${lines.join("\n")}\n` : "");
        lines.length = 0;
        for (const [tabId, tab] of runtime.tabs) {
          for (const entry of tab.console) lines.push(JSON.stringify({ tabId, ...entry }));
        }
        writeFileSync(join(finished.spoolDir, "console.jsonl"), lines.length > 0 ? `${lines.join("\n")}\n` : "");
        writeFileSync(
          join(finished.spoolDir, "manifest.json"),
          JSON.stringify(
            {
              format: "codepilot-desktop-trace",
              version: 1,
              backend: "desktop",
              startedAt: finished.startedAt,
              stoppedAt: Date.now(),
            },
            null,
            2,
          ),
        );
        const entries: Array<{ name: string; bytes: Uint8Array }> = [];
        for (const top of ["manifest.json", "timeline.jsonl", "network.jsonl", "console.jsonl"]) {
          entries.push({
            name: top,
            bytes: new Uint8Array(readFileSync(join(finished.spoolDir, top))),
          });
        }
        for (const name of readdirSync(join(finished.spoolDir, "states")).sort()) {
          entries.push({
            name: `states/${name}`,
            bytes: new Uint8Array(readFileSync(join(finished.spoolDir, "states", name))),
          });
        }
        return zipStore(entries);
      } finally {
        rmSync(finished.spoolDir, { recursive: true, force: true });
      }
    },

    async downloadEntries(tabId: string): Promise<BrowserDownloadEntry[]> {
      const tab = requireTab(runtime, tabId);
      return [...tab.downloads];
    },

    async networkEntries(tabId: string): Promise<import("./types.js").BrowserNetworkEntry[]> {
      const tab = requireTab(runtime, tabId);
      return [...tab.network];
    },
    async consoleEntries(tabId: string) {
      const tab = runtime.tabs.get(tabId);
      if (!tab) throw new BrowserError("no_such_tab", `unknown browser tab ${tabId}`);
      return [...tab.console];
    },
    async close(): Promise<void> {
      if (runtime.closeSent) return;
      runtime.closeSent = true;
      runtime.tabs.clear();
      if (runtime.trace) {
        rmSync(runtime.trace.spoolDir, { recursive: true, force: true });
        runtime.trace = null;
      }
      await runtime.channel.send({ kind: "closeBackend" }).catch(() => undefined);
    },
  };
}

export function createDesktopBackend(options: DesktopBackendOptions): BrowserBackend {
  const runtime: DesktopRuntime = {
    channel: options.channel,
    allowLocal: options.allowLocal === true,
    downloadDir: options.downloadDir ?? mkdtempSync(join(tmpdir(), "codepilot-dl-")),
    tabs: new Map(),
    detached: false,
    closeSent: false,
    downloadsConfigured: "pending",
    trace: null,
  };
  mkdirSync(runtime.downloadDir, { recursive: true });
  registerDesktopEvents(runtime);
  return {
    ...createDesktopTabMethods(runtime),
    ...createDesktopInteractionMethods(runtime),
    ...createDesktopTraceMethods(runtime),
    isDetached: () => runtime.detached,
  };
}

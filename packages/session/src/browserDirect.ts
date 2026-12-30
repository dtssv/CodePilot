// User-invoked browser control (`/browser …`). The user drives the session
// browser explicitly — no model judgment decides whether these actions run,
// which is exactly why they work when no provider is reachable and why they
// need no permission prompt: the user typed the action themselves, the same
// consent shape as `!` shell commands. The finished action persists as a
// `browser_direct` event: passive context that never starts a turn, deferred
// to turn end when the session is busy so user text never lands inside an
// open tool pair (the ordering invariant user_bash established).

import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { BrowserSessionManager } from "@codepilot/browser/manager.js";
import { detectImportSources, importCookiesFromSource } from "@codepilot/browser/cookieImport.js";

interface BrowserDirectHost {
  turns: Pick<import("./sessionDomains.js").SessionTurnsDomain, "isBusy">;
  config: CodepilotConfig;
  events: readonly Event[];
  appendEvent(event: Event): void;
  browserManager: BrowserSessionManager | null;
  artifacts: {
    write(blob: string | Uint8Array, hint: string): Promise<string>;
  };
  persistEvent(e: Event): Promise<void>;
  notify(e: Event): void;
  subscribe?(listener: (e: Event) => void): () => void;
  activateBrowserTools?: (() => boolean) | undefined;
  rebuildSystemPrompt?: (() => Promise<void>) | undefined;
}

/** Per-session control state keyed by object identity — the current tab the
 * user's verbs target. Shared with the agent's own browsing: the manager is
 * one per session either way. */
interface ControlState {
  currentTabId: string | null;
}

const stateByHost = new WeakMap<BrowserDirectHost, ControlState>();
const deferredByHost = new WeakMap<BrowserDirectHost, Event[]>();
const flushArmed = new WeakSet<BrowserDirectHost>();

function stateFor(host: BrowserDirectHost): ControlState {
  let s = stateByHost.get(host);
  if (!s) {
    s = { currentTabId: null };
    stateByHost.set(host, s);
  }
  return s;
}

interface VerbResult {
  output: string;
  ok: boolean;
}

function usage(): VerbResult {
  return {
    ok: false,
    output: [
      "usage: /browser <verb>",
      "  open <url>          new tab, becomes current",
      "  navigate <url>      current tab to url  (alias: go)",
      "  snapshot            accessibility tree with refs  (alias: snap)",
      "  screenshot          capture to an artifact  (alias: shot)",
      "  click <ref>         click element, e.g. click e5",
      "  fill <ref> <text>   type into element",
      "  press <key>         key press, e.g. press Enter",
      "  scroll <dy>         vertical scroll, pixels",
      "  eval <js>           evaluate javascript in the page",
      "  import <browser>    import login-state cookies (chrome/edge/brave/arc)",
      "  console             console ring",
      "  network             network ring  (alias: net)",
      "  downloads           download ring  (alias: dl)",
      "  tabs                list tabs, current marked",
      "  use <tabId>         switch current tab",
      "  close               close current tab",
      "  wait <ms>           wait then report the url",
    ].join("\n"),
  };
}

function requireManager(host: BrowserDirectHost): BrowserSessionManager | VerbResult {
  if (!host.config.browser?.enabled) {
    return {
      ok: false,
      output: "browser control is disabled — set browser.enabled true in ~/.codepilot/config.json",
    };
  }
  if (!host.browserManager) {
    return {
      ok: false,
      output: "the session browser is not initialized — browser.enabled was off when this session started; start a new session",
    };
  }
  return host.browserManager;
}

function isManager(x: BrowserSessionManager | VerbResult): x is BrowserSessionManager {
  return typeof (x as BrowserSessionManager).openTab === "function";
}

/** Handle the browser-inspection verbs (console/network/downloads/tabs/use/
 * close). Returns null when the verb belongs to the main dispatcher. */
async function execBrowserInspectionVerb(
  manager: BrowserSessionManager,
  state: ControlState,
  verb: string,
  rest: string,
  currentTab: () => string | VerbResult,
): Promise<VerbResult | null> {
  switch (verb) {
    case "console": {
      const tabId = currentTab();
      if (typeof tabId !== "string") return tabId;
      const entries = await manager.consoleEntries(tabId);
      if (entries.length === 0) return { ok: true, output: "(console ring empty)" };
      return {
        ok: true,
        output: entries.map((e) => `[${e.level}] ${e.text}`).join("\n"),
      };
    }
    case "network":
    case "net": {
      const tabId = currentTab();
      if (typeof tabId !== "string") return tabId;
      const entries = await manager.networkEntries(tabId);
      if (entries.length === 0) return { ok: true, output: "(network ring empty)" };
      return {
        ok: true,
        output: entries
          .map((e) => `${e.method} ${e.url} — ${e.status ?? e.failure ?? "pending"}${e.durationMs != null ? ` ${e.durationMs}ms` : ""}`)
          .join("\n"),
      };
    }
    case "downloads":
    case "dl": {
      const tabId = currentTab();
      if (typeof tabId !== "string") return tabId;
      const entries = await manager.downloadEntries(tabId);
      if (entries.length === 0) return { ok: true, output: "(no downloads captured)" };
      return {
        ok: true,
        output: entries.map((e) => `${e.filename} — ${e.path ?? e.failure ?? "incomplete"}`).join("\n"),
      };
    }
    case "tabs": {
      const mgr = manager as unknown as {
        listTabs?: (() => Array<{ tabId: string; url: string }>) | undefined;
      };
      if (typeof mgr.listTabs === "function") {
        const tabs = mgr.listTabs();
        if (tabs.length === 0) return { ok: true, output: "(no tabs)" };
        return {
          ok: true,
          output: tabs.map((t) => `${t.tabId === state.currentTabId ? "→" : " "} ${t.tabId} — ${t.url}`).join("\n"),
        };
      }
      return {
        ok: true,
        output: state.currentTabId ? `current: ${state.currentTabId}` : "(no current tab)",
      };
    }
    case "use": {
      if (!rest) return { ok: false, output: "usage: /browser use <tabId>" };
      const tabId = rest.split(/\s+/)[0];
      if (!tabId) return { ok: false, output: "usage: /browser use <tabId>" };
      const mgr = manager as unknown as {
        listTabs?: (() => Array<{ tabId: string }>) | undefined;
      };
      if (typeof mgr.listTabs === "function" && !mgr.listTabs().some((t) => t.tabId === tabId)) {
        return {
          ok: false,
          output: `unknown tab ${tabId} — /browser tabs to list`,
        };
      }
      state.currentTabId = tabId;
      return { ok: true, output: `current tab is now ${tabId}` };
    }
    case "close": {
      const tabId = currentTab();
      if (typeof tabId !== "string") return tabId;
      await manager.closeTab(tabId);
      state.currentTabId = null;
      return { ok: true, output: `closed ${tabId}` };
    }
    default:
      return null;
  }
}

/** Execute one verb line against the session browser. Never throws — the
 * outcome is always renderable text, failures included. */
export async function execBrowserVerb(host: BrowserDirectHost, line: string): Promise<VerbResult> {
  const manager = requireManager(host);
  if (!isManager(manager)) return manager;
  const state = stateFor(host);
  const parts = line.trim().split(/\s+/);
  const verb = (parts[0] ?? "").toLowerCase();
  const rest = line
    .trim()
    .slice(parts[0]?.length ?? 0)
    .trim();

  const currentTab = (): string | { output: string; ok: false } => {
    if (!state.currentTabId) {
      return {
        ok: false,
        output: "no current tab — /browser open <url> first",
      };
    }
    return state.currentTabId;
  };

  try {
    const inspection = await execBrowserInspectionVerb(manager, state, verb, rest, currentTab);
    if (inspection) return inspection;
    switch (verb) {
      case "":
        return usage();
      case "open": {
        if (!rest) return { ok: false, output: "usage: /browser open <url>" };
        const url = /^https?:\/\//i.test(rest) ? rest : `https://${rest}`;
        const tab = await manager.openTab({ url });
        state.currentTabId = tab.tabId;
        return {
          ok: true,
          output: `opened ${tab.url} — tab ${tab.tabId} (generation ${tab.generation})`,
        };
      }
      case "navigate":
      case "go": {
        if (!rest) return { ok: false, output: "usage: /browser navigate <url>" };
        const tabId = currentTab();
        if (typeof tabId !== "string") return tabId;
        const url = /^https?:\/\//i.test(rest) ? rest : `https://${rest}`;
        const tab = await manager.navigate(tabId, url);
        return {
          ok: true,
          output: `navigated to ${tab.url} (generation ${tab.generation})`,
        };
      }
      case "snapshot":
      case "snap": {
        const tabId = currentTab();
        if (typeof tabId !== "string") return tabId;
        const snap = await manager.snapshotTab(tabId, {
          maxNodes: 500,
          maxChars: 20_000,
        });
        const body = snap.text || "(page has no interactive or structural elements)";
        const truncNote = snap.truncated ? "\n(snapshot truncated — full text available via a larger capture)" : "";
        return { ok: true, output: `${body}${truncNote}` };
      }
      case "screenshot":
      case "shot": {
        const tabId = currentTab();
        if (typeof tabId !== "string") return tabId;
        const image = await manager.screenshot(tabId);
        const ref = await host.artifacts.write(image.bytes, "browser-screenshot.png");
        return {
          ok: true,
          output: `screenshot captured — ${image.width}x${image.height} (artifact: ${ref})`,
        };
      }
      case "click": {
        if (!rest) return { ok: false, output: "usage: /browser click <ref>" };
        const ref = rest.split(/\s+/)[0];
        if (!ref) return { ok: false, output: "usage: /browser click <ref>" };
        const tabId = currentTab();
        if (typeof tabId !== "string") return tabId;
        const result = await manager.click(tabId, ref);
        return {
          ok: true,
          output: `click ok — now at ${result.url} (generation ${result.generation})`,
        };
      }
      case "fill": {
        const ref = parts[1];
        const text = line
          .trim()
          .slice((parts[0] ?? "").length)
          .trim()
          .slice(ref?.length ?? 0)
          .trim();
        if (!ref || !text) return { ok: false, output: "usage: /browser fill <ref> <text>" };
        const tabId = currentTab();
        if (typeof tabId !== "string") return tabId;
        const result = await manager.fill(tabId, ref, text);
        return {
          ok: true,
          output: `fill ok — now at ${result.url} (generation ${result.generation})`,
        };
      }
      case "press": {
        if (!rest) return { ok: false, output: "usage: /browser press <key>" };
        const key = rest.split(/\s+/)[0];
        if (!key) return { ok: false, output: "usage: /browser press <key>" };
        const tabId = currentTab();
        if (typeof tabId !== "string") return tabId;
        const result = await manager.press(tabId, key);
        return {
          ok: true,
          output: `press ok — now at ${result.url} (generation ${result.generation})`,
        };
      }
      case "scroll": {
        const dy = Number.parseInt(rest, 10);
        if (!Number.isFinite(dy))
          return {
            ok: false,
            output: "usage: /browser scroll <dy> — pixels, negative is up",
          };
        const tabId = currentTab();
        if (typeof tabId !== "string") return tabId;
        const result = await manager.scroll(tabId, 0, dy);
        return {
          ok: true,
          output: `scroll ok — now at ${result.url} (generation ${result.generation})`,
        };
      }
      case "eval":
      case "evaluate": {
        if (!rest) return { ok: false, output: "usage: /browser eval <javascript>" };
        const tabId = currentTab();
        if (typeof tabId !== "string") return tabId;
        const value = await manager.evaluate(tabId, rest);
        const rendered = typeof value === "string" ? value : JSON.stringify(value);
        return { ok: true, output: `eval ⇒ ${rendered ?? "undefined"}` };
      }
      case "import":
        return await runBrowserImport(manager, rest);
      case "wait": {
        const ms = Math.min(Number.parseInt(rest, 10) || 1000, 30_000);
        const tabId = currentTab();
        if (typeof tabId !== "string") return tabId;
        await new Promise((r) => setTimeout(r, ms));
        const snap = await manager.snapshotTab(tabId, { maxNodes: 1, maxChars: 100 }).catch(() => null);
        return {
          ok: true,
          output: `waited ${ms}ms — now at ${snap?.url ?? "(unavailable)"}`,
        };
      }
      default:
        return {
          ok: false,
          output: `unknown verb "${verb}"\n${usage().output}`,
        };
    }
  } catch (err) {
    return {
      ok: false,
      output: `${verb} failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function runBrowserImport(manager: BrowserSessionManager, rest: string): Promise<VerbResult> {
  const sourceId = rest.split(/\s+/)[0] ?? "";
  if (!sourceId) {
    const found = detectImportSources();
    if (found.length === 0) {
      return {
        ok: true,
        output: "no chromium-family browser profiles detected on this machine",
      };
    }
    return {
      ok: true,
      output: `usage: /browser import <browser>\navailable: ${found.map((s) => `${s.id} (${s.name})`).join(", ")}`,
    };
  }
  const source = detectImportSources().find((s) => s.id === sourceId);
  if (!source) {
    return {
      ok: false,
      output: `unknown or unavailable browser "${sourceId}" — /browser import with no arguments lists what is detected`,
    };
  }
  const cookies = await importCookiesFromSource(source);
  if (cookies.length === 0) {
    return { ok: true, output: `${source.name}: no decryptable cookies found` };
  }
  const accepted = await manager.addCookies(cookies);
  return {
    ok: true,
    output: `imported ${accepted}/${cookies.length} cookies from ${source.name} — login states now apply to the session browser`,
  };
}

let directCounter = 0;

/** Execute a `/browser` line and record it. The durable event lands
 * immediately when idle or defers to turn end when busy — the same ordering
 * invariant as user_bash, enforced through the same deferral mechanics. */
export async function sessionRunBrowserDirect(host: BrowserDirectHost, line: string): Promise<Extract<Event, { type: "browser_direct" }>> {
  directCounter += 1;
  const id = `bd_${Date.now().toString(36)}_${directCounter}`;
  if (host.activateBrowserTools?.()) {
    await host.rebuildSystemPrompt?.().catch(() => undefined);
  }
  const result = await execBrowserVerb(host, line);
  const ev: Event = {
    type: "browser_direct",
    id,
    command: line,
    output: result.output,
    ok: result.ok,
    ts: Date.now(),
  } as Event;
  if (host.turns.isBusy()) {
    const queue = deferredByHost.get(host) ?? [];
    queue.push(ev);
    deferredByHost.set(host, queue);
    armBrowserDirectFlush(host);
  } else {
    host.appendEvent(ev);
    void host.persistEvent(ev).catch(() => undefined);
    host.notify(ev);
  }
  return ev as Extract<Event, { type: "browser_direct" }>;
}

function armBrowserDirectFlush(host: BrowserDirectHost): void {
  if (flushArmed.has(host) || typeof host.subscribe !== "function") return;
  flushArmed.add(host);
  const unsubscribe = host.subscribe((e) => {
    if (e.type !== "status" || e.status !== "idle") return;
    unsubscribe();
    flushArmed.delete(host);
    flushBrowserDirectDeferral(host);
  });
}

export function flushBrowserDirectDeferral(host: BrowserDirectHost): void {
  const queue = deferredByHost.get(host);
  if (!queue || queue.length === 0) return;
  deferredByHost.delete(host);
  for (const ev of queue) {
    host.appendEvent(ev);
    void host.persistEvent(ev).catch(() => undefined);
    host.notify(ev);
  }
}

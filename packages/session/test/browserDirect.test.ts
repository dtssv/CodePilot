// Verifies `/browser` direct-control semantics: verb parsing and outcomes,
// the durable browser_direct event shape, and the busy-session deferral that
// keeps user text out of an open tool pair.

import { describe, expect, it } from "vitest";
import { execBrowserVerb, sessionRunBrowserDirect } from "../src/browserDirect.js";
import type { Event } from "@codepilot/contracts/events.js";

function makeManager(overrides: Record<string, unknown> = {}) {
  const tabs: Array<{ tabId: string; url: string }> = [];
  let counter = 0;
  return {
    tabs,
    openTab: async ({ url }: { url: string }) => {
      counter += 1;
      const tabId = `tab-${counter}`;
      tabs.push({ tabId, url });
      return { tabId, url, generation: 1 };
    },
    navigate: async (tabId: string, url: string) => {
      const tab = tabs.find((t) => t.tabId === tabId);
      if (tab) tab.url = url;
      return { url, generation: 2 };
    },
    snapshotTab: async () => ({
      text: 'button "OK" [ref=e1]',
      truncated: false,
      url: tabs[0]?.url ?? "",
    }),
    screenshot: async () => ({
      bytes: new Uint8Array([1, 2, 3]),
      width: 800,
      height: 600,
    }),
    click: async () => ({ url: tabs[0]?.url ?? "", generation: 3 }),
    fill: async () => ({ url: "", generation: 3 }),
    press: async () => ({ url: "", generation: 3 }),
    scroll: async () => ({ url: "", generation: 3 }),
    evaluate: async (_tabId: string, js: string) => `result-of:${js}`,
    consoleEntries: async () => [{ level: "warn", text: "deprecated api" }],
    networkEntries: async () => [{ method: "GET", url: "https://x.test/", status: 200, durationMs: 42 }],
    downloadEntries: async () => [],
    closeTab: async () => {},
    listTabs: () => tabs.map((t) => ({ ...t })),
    ...overrides,
  };
}

function makeHost(manager: unknown, opts: { browserEnabled?: boolean; busy?: boolean } = {}) {
  const events: Event[] = [];
  const persisted: Event[] = [];
  const host = {
    turns: { isBusy: () => opts.busy === true },
    config: { browser: { enabled: opts.browserEnabled !== false } } as never,
    events,
    appendEvent: (e: Event) => {
      events.push(e);
    },
    browserManager: manager as never,
    artifacts: {
      write: async (_blob: unknown, hint: string) => `artifact://${hint}`,
    },
    persistEvent: async (e: Event) => {
      persisted.push(e);
    },
    notify: () => {},
  };
  return { host, events, persisted };
}

describe("execBrowserVerb", () => {
  it("rejects when browser control is disabled", async () => {
    const { host } = makeHost(makeManager(), { browserEnabled: false });
    const res = await execBrowserVerb(host as never, "open example.com");
    expect(res.ok).toBe(false);
    expect(res.output).toContain("disabled");
  });

  it("usage for empty and unknown verbs", async () => {
    const { host } = makeHost(makeManager());
    const empty = await execBrowserVerb(host as never, "");
    expect(empty.ok).toBe(false);
    expect(empty.output).toContain("usage:");
    const unknown = await execBrowserVerb(host as never, "explode now");
    expect(unknown.ok).toBe(false);
    expect(unknown.output).toContain("unknown verb");
  });

  it("tab-dependent verbs fail honestly before any tab is open", async () => {
    const { host } = makeHost(makeManager());
    for (const line of ["snapshot", "click e1", "console", "navigate https://x.test"]) {
      const res = await execBrowserVerb(host as never, line);
      expect(res.ok).toBe(false);
      expect(res.output).toContain("no current tab");
    }
  });

  it("open bare hostnames gains https and becomes the current tab", async () => {
    const mgr = makeManager();
    const { host } = makeHost(mgr);
    const res = await execBrowserVerb(host as never, "open example.com");
    expect(res.ok).toBe(true);
    expect(res.output).toContain("https://example.com");
    expect(mgr.tabs[0]?.url).toBe("https://example.com");
  });

  it("snapshot and eval operate on the current tab after open", async () => {
    const { host } = makeHost(makeManager());
    await execBrowserVerb(host as never, "open https://x.test");
    const snap = await execBrowserVerb(host as never, "snapshot");
    expect(snap.ok).toBe(true);
    expect(snap.output).toContain("[ref=e1]");
    const ev = await execBrowserVerb(host as never, "eval 1+1");
    expect(ev.ok).toBe(true);
    expect(ev.output).toContain("result-of:1+1");
  });

  it("screenshot writes an artifact and reports dimensions", async () => {
    const { host } = makeHost(makeManager());
    await execBrowserVerb(host as never, "open https://x.test");
    const res = await execBrowserVerb(host as never, "screenshot");
    expect(res.ok).toBe(true);
    expect(res.output).toContain("800x600");
    expect(res.output).toContain("artifact://browser-screenshot.png");
  });

  it("never throws — manager failures become failed outcomes", async () => {
    const mgr = makeManager({
      openTab: async () => {
        throw new Error("backend exploded");
      },
    });
    const { host } = makeHost(mgr);
    const res = await execBrowserVerb(host as never, "open https://x.test");
    expect(res.ok).toBe(false);
    expect(res.output).toContain("backend exploded");
  });
});

describe("sessionRunBrowserDirect", () => {
  it("persists a durable browser_direct event with the verbatim command line", async () => {
    const { host, persisted } = makeHost(makeManager());
    const ev = await sessionRunBrowserDirect(host as never, "open https://x.test");
    expect(ev.type).toBe("browser_direct");
    expect(ev.command).toBe("open https://x.test");
    expect(ev.ok).toBe(true);
    expect(ev.id).toMatch(/^bd_/);
    expect(persisted.some((e) => e.type === "browser_direct" && e.id === ev.id)).toBe(true);
  });

  it("defers emission while the session is busy and never inside a tool pair", async () => {
    const { host, events } = makeHost(makeManager(), { busy: true });
    const ev = await sessionRunBrowserDirect(host as never, "open https://x.test");
    expect(ev.type).toBe("browser_direct");
    // Busy sessions hold the event out of the live stream until turn end.
    expect(events.filter((e) => e.type === "browser_direct").length).toBe(0);
  });

  it("emits immediately when idle", async () => {
    const { host, events } = makeHost(makeManager(), { busy: false });
    await sessionRunBrowserDirect(host as never, "open https://x.test");
    expect(events.some((e) => e.type === "browser_direct")).toBe(true);
  });
});

describe("execBrowserVerb import", () => {
  it("rejects an unknown browser id without touching the keychain", async () => {
    const { host } = makeHost(makeManager());
    const result = await execBrowserVerb(host as never, "import firefox");
    expect(result.ok).toBe(false);
    expect(result.output).toContain("firefox");
  });

  it("lists usage or detected sources when no browser id is given", async () => {
    const { host } = makeHost(makeManager());
    const result = await execBrowserVerb(host as never, "import");
    expect(result.ok).toBe(true);
    expect(result.output).toMatch(/usage|no chromium-family/);
  });
});

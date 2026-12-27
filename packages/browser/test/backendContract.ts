// Shared BrowserBackend contract: every implementation (controlled Chromium
// and the desktop webview host) must satisfy the same externally observable
// behavior for tab lifecycle, generation-scoped refs, interaction, capture,
// diagnostics, file transfer and trace recording.

import { describe, expect, test, beforeAll, afterAll } from "vitest";
import type { BrowserBackend } from "../src/types.js";

export interface BrowserBackendContractFixture {
  /** Base URL of the contract fixture server. */
  baseUrl: string;
  /** Absolute path of a real file for upload tests. */
  uploadFile: string;
  /** Expected `name:size` string observed in the page after upload. */
  uploadExpected: string;
  /** Controlled directory downloads must land in. */
  downloadDir: string;
  downloadFilename: string;
  downloadPayload: string;
}

export interface BrowserBackendContractOptions {
  label: string;
  fixture: () => BrowserBackendContractFixture;
  createBackend: () => Promise<BrowserBackend>;
  skip?: boolean;
}

async function waitUntil<T>(fn: () => Promise<T>, predicate: (value: T) => boolean, timeoutMs = 8000, intervalMs = 50): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await fn();
  while (!predicate(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    value = await fn();
  }
  return value;
}

async function waitReady(backend: BrowserBackend, tabId: string, pathPart?: string): Promise<void> {
  const check = pathPart
    ? `document.readyState === "complete" && location.pathname.includes(${JSON.stringify(pathPart)})`
    : 'document.readyState === "complete"';
  await waitUntil(
    async () => {
      try {
        return await backend.evaluate(tabId, check);
      } catch {
        return false;
      }
    },
    (ready) => ready === true,
  );
}

export function describeBrowserBackendContract(options: BrowserBackendContractOptions): void {
  const suite = options.skip ? describe.skip : describe;
  suite(`BrowserBackend contract: ${options.label}`, () => {
    let backend: BrowserBackend;

    beforeAll(async () => {
      backend = await options.createBackend();
    }, 30_000);

    afterAll(async () => {
      await backend?.close().catch(() => undefined);
    });

    test("capabilities match the implemented feature surface", () => {
      const caps = backend.capabilities();
      expect(caps).toMatchObject({
        network: true,
        console: true,
        upload: true,
        download: true,
        trace: true,
      });
      expect(caps.multiFrame).toBe(false);
    });

    test("openTab returns a daemon-owned tab id, generation 1, and the loaded URL", async () => {
      const fixture = options.fixture();
      const tab = await backend.openTab({ url: `${fixture.baseUrl}/` });
      try {
        expect(tab.tabId).toMatch(/^tab_/);
        expect(tab.generation).toBe(1);
        expect(tab.url).toContain("127.0.0.1");
        await waitReady(backend, tab.tabId);
        expect(await backend.evaluate(tab.tabId, "document.querySelector('h1')?.textContent")).toBe("contract fixture");
      } finally {
        await backend.closeTab(tab.tabId).catch(() => undefined);
      }
    }, 30_000);

    test("snapshot exposes roles, names, sensitive metadata, and opaque keys", async () => {
      const fixture = options.fixture();
      const tab = await backend.openTab({ url: `${fixture.baseUrl}/` });
      try {
        await waitReady(backend, tab.tabId);
        const snap = await backend.snapshot(tab.tabId, { maxNodes: 500 });
        expect(snap.tabId).toBe(tab.tabId);
        expect(snap.generation).toBe(tab.generation);
        const roles = snap.nodes.map((node) => node.role);
        expect(roles).toContain("textbox");
        expect(roles).toContain("button");
        expect(roles).toContain("link");
        expect(snap.nodes.some((node) => node.name.includes("user"))).toBe(true);
        expect(snap.nodes.some((node) => node.name.includes("sign in"))).toBe(true);
        expect(snap.nodes.find((node) => node.name.includes("sign in"))?.submitsForm).toBe(true);
        expect(snap.nodes.some((node) => node.inputType === "password")).toBe(true);
        expect(snap.nodes.some((node) => node.autocomplete === "cc-number")).toBe(true);
        expect(snap.nodes.every((node) => node.backendKey.length > 0)).toBe(true);
      } finally {
        await backend.closeTab(tab.tabId).catch(() => undefined);
      }
    }, 30_000);

    test("fill and click drive real page behavior", async () => {
      const fixture = options.fixture();
      const tab = await backend.openTab({ url: `${fixture.baseUrl}/` });
      try {
        await waitReady(backend, tab.tabId);
        const snap = await backend.snapshot(tab.tabId, { maxNodes: 500 });
        const userKey = snap.nodes.find((node) => node.role === "textbox" && node.name.includes("user"))?.backendKey;
        const signInKey = snap.nodes.find((node) => node.name.includes("sign in"))?.backendKey;
        expect(userKey).toBeTruthy();
        expect(signInKey).toBeTruthy();
        await backend.fill(tab.tabId, userKey!, "alice");
        expect(await backend.evaluate(tab.tabId, "document.getElementById('user').value")).toBe("alice");
        await backend.click(tab.tabId, signInKey!);
        await waitUntil(
          () => backend.evaluate(tab.tabId, "document.getElementById('out').textContent"),
          (text) => text === "clicked:alice",
        );
        expect(await backend.evaluate(tab.tabId, "document.getElementById('out').textContent")).toBe("clicked:alice");
      } finally {
        await backend.closeTab(tab.tabId).catch(() => undefined);
      }
    }, 30_000);

    test("screenshot returns PNG bytes with positive dimensions", async () => {
      const fixture = options.fixture();
      const tab = await backend.openTab({ url: `${fixture.baseUrl}/` });
      try {
        await waitReady(backend, tab.tabId);
        const image = await backend.screenshot(tab.tabId);
        expect(image.bytes.length).toBeGreaterThan(100);
        expect(Array.from(image.bytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
        expect(image.width).toBeGreaterThan(100);
        expect(image.height).toBeGreaterThan(100);
      } finally {
        await backend.closeTab(tab.tabId).catch(() => undefined);
      }
    }, 30_000);

    test("console entries capture logs and page errors and clear on navigation", async () => {
      const fixture = options.fixture();
      const tab = await backend.openTab({ url: `${fixture.baseUrl}/` });
      try {
        await waitReady(backend, tab.tabId);
        await backend.evaluate(
          tab.tabId,
          `console.log("contract-log"); console.warn("contract-warn"); setTimeout(() => { throw new Error("contract-page-error"); }, 0); "scheduled"`,
        );
        const entries = await waitUntil(
          () => backend.consoleEntries(tab.tabId),
          (list) => {
            const text = list.map((entry) => entry.text).join("\n");
            return text.includes("contract-log") && text.includes("contract-warn") && text.includes("contract-page-error");
          },
        );
        const log = entries.find((entry) => entry.text.includes("contract-log"));
        expect(log?.kind).toBe("console");
        expect(log?.level).toBe("log");
        const warn = entries.find((entry) => entry.text.includes("contract-warn"));
        expect(warn?.level).toMatch(/warn/i);
        const pageError = entries.find((entry) => entry.text.includes("contract-page-error"));
        expect(pageError?.kind).toBe("pageerror");
        expect(pageError?.level).toBe("error");

        const next = await backend.navigate(tab.tabId, `${fixture.baseUrl}/next`);
        expect(next.url).toContain("/next");
        await waitReady(backend, tab.tabId, "/next");
        const after = await waitUntil(
          () => backend.consoleEntries(tab.tabId),
          (list) => list.length === 0,
        );
        expect(after).toEqual([]);
      } finally {
        await backend.closeTab(tab.tabId).catch(() => undefined);
      }
    }, 30_000);

    test("network entries capture requests, redact query values, and clear on navigation", async () => {
      const fixture = options.fixture();
      const tab = await backend.openTab({ url: `${fixture.baseUrl}/` });
      try {
        await waitReady(backend, tab.tabId);
        await backend.evaluate(tab.tabId, `fetch('/api/data?token=secret-value&mode=safe').catch(() => {}); fetch('/missing').catch(() => {}); "started"`);
        const entries = await waitUntil(
          () => backend.networkEntries(tab.tabId),
          (list) => list.some((entry) => entry.url.includes("/api/data")) && list.some((entry) => entry.url.includes("/missing")),
        );
        const api = entries.find((entry) => entry.url.includes("/api/data"));
        expect(api?.method).toBe("GET");
        expect(api?.status).toBe(200);
        expect(api?.url).toContain("token");
        expect(api?.url).toContain("mode");
        expect(api?.url).not.toContain("secret-value");
        const missing = entries.find((entry) => entry.url.includes("/missing"));
        expect(missing?.status).toBe(404);

        await backend.navigate(tab.tabId, `${fixture.baseUrl}/next`);
        await waitReady(backend, tab.tabId, "/next");
        const after = await waitUntil(
          () => backend.networkEntries(tab.tabId),
          (list) => list.every((entry) => !entry.url.includes("/api/data") && !entry.url.includes("/missing")),
        );
        expect(after.some((entry) => entry.url.includes("/api/data"))).toBe(false);
        expect(after.some((entry) => entry.url.includes("/missing"))).toBe(false);
      } finally {
        await backend.closeTab(tab.tabId).catch(() => undefined);
      }
    }, 30_000);

    test("upload sets files on the page's file input", async () => {
      const fixture = options.fixture();
      const tab = await backend.openTab({ url: `${fixture.baseUrl}/` });
      try {
        await waitReady(backend, tab.tabId);
        const snap = await backend.snapshot(tab.tabId, { maxNodes: 500 });
        const picker = snap.nodes.find((node) => node.name.includes("pick"));
        expect(picker).toBeTruthy();
        await backend.upload(tab.tabId, picker!.backendKey, [fixture.uploadFile]);
        const observed = await backend.evaluate(
          tab.tabId,
          `(() => { const f = document.getElementById('picker').files; return f.length === 1 ? f[0].name + ':' + f[0].size : 'none'; })()`,
        );
        expect(observed).toBe(fixture.uploadExpected);
      } finally {
        await backend.closeTab(tab.tabId).catch(() => undefined);
      }
    }, 30_000);

    test("download captures a page-triggered file into the controlled directory", async () => {
      const fixture = options.fixture();
      const tab = await backend.openTab({ url: `${fixture.baseUrl}/` });
      try {
        await waitReady(backend, tab.tabId);
        await backend.evaluate(tab.tabId, `document.getElementById('download').click(); "clicked"`);
        const entries = await waitUntil(
          () => backend.downloadEntries(tab.tabId),
          (list) => list.length > 0,
        );
        expect(entries).toHaveLength(1);
        expect(entries[0]?.filename).toBe(fixture.downloadFilename);
        expect(entries[0]?.failure).toBeUndefined();
        expect(entries[0]?.sizeBytes).toBe(Buffer.byteLength(fixture.downloadPayload));
        expect(entries[0]?.path.startsWith(fixture.downloadDir)).toBe(true);
        const { readFileSync } = await import("node:fs");
        expect(readFileSync(entries[0]!.path, "utf8")).toBe(fixture.downloadPayload);

        await backend.navigate(tab.tabId, `${fixture.baseUrl}/next`);
        await waitReady(backend, tab.tabId, "/next");
        const after = await waitUntil(
          () => backend.downloadEntries(tab.tabId),
          (list) => list.length === 0,
        );
        expect(after).toEqual([]);
      } finally {
        await backend.closeTab(tab.tabId).catch(() => undefined);
      }
    }, 30_000);

    test("navigation bumps generation and invalidates stale backend keys", async () => {
      const fixture = options.fixture();
      const tab = await backend.openTab({ url: `${fixture.baseUrl}/` });
      try {
        await waitReady(backend, tab.tabId);
        const snap = await backend.snapshot(tab.tabId, { maxNodes: 500 });
        const oldKey = snap.nodes.find((node) => node.name.includes("sign in"))?.backendKey;
        expect(oldKey).toBeTruthy();

        const after = await backend.navigate(tab.tabId, `${fixture.baseUrl}/next`);
        expect(after.generation).toBeGreaterThan(tab.generation);
        expect(after.url).toContain("/next");
        await waitReady(backend, tab.tabId, "/next");

        const nextSnap = await backend.snapshot(tab.tabId, { maxNodes: 500 });
        expect(nextSnap.generation).toBeGreaterThanOrEqual(after.generation);
        expect(nextSnap.nodes.some((node) => node.name.includes("other"))).toBe(true);

        await expect(backend.click(tab.tabId, oldKey!)).rejects.toMatchObject({
          code: expect.stringMatching(/stale_ref|document_changed|no_such_ref/),
        });
        await expect(backend.fill(tab.tabId, oldKey!, "stale")).rejects.toMatchObject({
          code: expect.stringMatching(/stale_ref|document_changed|no_such_ref/),
        });
      } finally {
        await backend.closeTab(tab.tabId).catch(() => undefined);
      }
    }, 30_000);

    test("trace lifecycle produces a zip archive and rejects invalid ordering", async () => {
      const fixture = options.fixture();
      await expect(backend.traceStop()).rejects.toThrow(/no trace recording/i);
      await backend.traceStart();
      try {
        await expect(backend.traceStart()).rejects.toThrow(/already/i);
        const tab = await backend.openTab({ url: `${fixture.baseUrl}/` });
        try {
          await waitReady(backend, tab.tabId);
          await backend.snapshot(tab.tabId, { maxNodes: 200 });
          await backend.evaluate(tab.tabId, "1 + 1");
        } finally {
          await backend.closeTab(tab.tabId).catch(() => undefined);
        }
        const zip = await backend.traceStop();
        expect(zip.length).toBeGreaterThan(100);
        expect(zip[0]).toBe(0x50);
        expect(zip[1]).toBe(0x4b);
      } catch (error) {
        await backend.traceStop().catch(() => undefined);
        throw error;
      }
    }, 30_000);
  });
}

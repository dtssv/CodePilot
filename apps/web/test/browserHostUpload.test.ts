import { describe, expect, test } from "vitest";
import { createBrowserHost, type WebviewLike, type BrowserHostDeps, type CdpBridge } from "../src/browser/host.js";

function fakeWebview(id: number): WebviewLike & { fire(type: string, detail?: unknown): void } {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  return {
    src: "about:blank",
    executeJavaScript: async () => null,
    sendInputEvent: () => {},
    capturePage: async () => ({ toPNG: () => new Uint8Array([1]) }),
    addEventListener: (type: string, handler: (...args: unknown[]) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(handler);
      listeners.set(type, list);
    },
    remove: () => {},
    getWebContentsId: () => id,
    fire(type: string, detail?: unknown) {
      for (const handler of listeners.get(type) ?? []) handler(detail);
    },
  };
}

/** CDP fake with request/response semantics: upload walks the document
 * query chain, so commands must answer like a real debugger. */
function fakeBridge(responder?: (method: string, params?: Record<string, unknown>) => unknown): CdpBridge & {
  commands: Array<{
    id: number;
    method: string;
    params?: Record<string, unknown>;
  }>;
} {
  const commands: Array<{
    id: number;
    method: string;
    params?: Record<string, unknown>;
  }> = [];
  return {
    commands,
    attach: async () => true,
    command: async (id, method, params) => {
      commands.push({ id, method, params });
      if (responder) return responder(method, params);
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 5 };
      return {};
    },
    onEvent: () => {},
  };
}

function depsFor(view: WebviewLike, bridge: CdpBridge, events: unknown[]): BrowserHostDeps {
  return {
    pushEvent: (e) => events.push(e),
    webviewFactory: () => view,
    cdpBridge: bridge,
  };
}

describe("host executor file upload via CDP bridge", () => {
  test("resolves the marked input and sets files through the DOM domain", async () => {
    const events: unknown[] = [];
    const bridge = fakeBridge();
    const view = fakeWebview(42);
    const host = createBrowserHost(depsFor(view, bridge, events));
    await host.execute({ kind: "openTab", tabId: "t1", url: "http://x/" });
    view.fire("dom-ready");
    await new Promise((r) => setTimeout(r, 0));

    await host.execute({
      kind: "upload",
      tabId: "t1",
      files: ["/tmp/a.png", "/tmp/b.png"],
    });

    const methods = bridge.commands.map((c) => c.method);
    expect(methods).toContain("DOM.getDocument");
    expect(methods).toContain("DOM.querySelector");
    expect(methods).toContain("DOM.setFileInputFiles");
    const query = bridge.commands.find((c) => c.method === "DOM.querySelector");
    expect((query?.params?.selector as string) ?? "").toContain("data-cp-upload-target");
    const setFiles = bridge.commands.find((c) => c.method === "DOM.setFileInputFiles");
    expect(setFiles?.params?.nodeId).toBe(5);
    expect(setFiles?.params?.files).toEqual(["/tmp/a.png", "/tmp/b.png"]);
  });

  test("fails honestly when the marked input is absent from the document", async () => {
    const events: unknown[] = [];
    // querySelector answers nodeId 0 — CDP's not-found sentinel.
    const bridge = fakeBridge((method) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 0 };
      return {};
    });
    const view = fakeWebview(42);
    const host = createBrowserHost(depsFor(view, bridge, events));
    await host.execute({ kind: "openTab", tabId: "t1", url: "http://x/" });
    view.fire("dom-ready");
    await new Promise((r) => setTimeout(r, 0));

    await expect(host.execute({ kind: "upload", tabId: "t1", files: ["/tmp/a.png"] })).rejects.toThrow(/not found|missing|no longer/i);
    const methods = bridge.commands.map((c) => c.method);
    expect(methods).not.toContain("DOM.setFileInputFiles");
  });

  test("fails honestly when no CDP bridge exists (plain-browser host)", async () => {
    const events: unknown[] = [];
    const view = fakeWebview(42);
    const host = createBrowserHost({
      pushEvent: (e) => events.push(e),
      webviewFactory: () => view,
    });
    await host.execute({ kind: "openTab", tabId: "t1", url: "http://x/" });
    await expect(host.execute({ kind: "upload", tabId: "t1", files: ["/tmp/a.png"] })).rejects.toThrow(/unsupported|bridge/i);
  });
});

describe("host executor upload byte transport", () => {
  function fakeFileBridge(opts?: { existing?: string[] }): {
    probeFiles: (paths: string[]) => Promise<boolean[]>;
    stageFile: (basename: string, bytesBase64: string) => Promise<string>;
    staged: Array<{ basename: string; bytesBase64: string }>;
    probed: string[][];
  } {
    const staged: Array<{ basename: string; bytesBase64: string }> = [];
    const probed: string[][] = [];
    return {
      staged,
      probed,
      probeFiles: async (paths: string[]) => {
        probed.push([...paths]);
        const existing = opts?.existing ?? [];
        return paths.map((p) => existing.includes(p));
      },
      stageFile: async (basename: string, bytesBase64: string) => {
        staged.push({ basename, bytesBase64 });
        return `/staging/rand/${basename}`;
      },
    };
  }

  test("returns a missing-result instead of setting files when paths are absent remotely and the caller opted in", async () => {
    const events: unknown[] = [];
    const bridge = fakeBridge();
    const fileBridge = fakeFileBridge({ existing: [] });
    const view = fakeWebview(42);
    const host = createBrowserHost({
      pushEvent: (e) => events.push(e),
      webviewFactory: () => view,
      cdpBridge: bridge,
      fileBridge,
    });
    await host.execute({ kind: "openTab", tabId: "t1", url: "http://x/" });
    view.fire("dom-ready");
    await new Promise((r) => setTimeout(r, 0));

    const result = await host.execute({
      kind: "upload",
      tabId: "t1",
      files: [{ path: "/daemon-only/a.png" }],
      allowMissingResult: true,
    });
    expect((result as { missing?: string[] })?.missing).toEqual(["/daemon-only/a.png"]);
    expect(bridge.commands.map((c) => c.method)).not.toContain("DOM.setFileInputFiles");
  });

  test("throws honestly for absent paths when the caller did not opt into missing-results", async () => {
    const events: unknown[] = [];
    const bridge = fakeBridge();
    const fileBridge = fakeFileBridge({ existing: [] });
    const view = fakeWebview(42);
    const host = createBrowserHost({
      pushEvent: (e) => events.push(e),
      webviewFactory: () => view,
      cdpBridge: bridge,
      fileBridge,
    });
    await host.execute({ kind: "openTab", tabId: "t1", url: "http://x/" });
    view.fire("dom-ready");
    await new Promise((r) => setTimeout(r, 0));

    await expect(
      host.execute({
        kind: "upload",
        tabId: "t1",
        files: ["/daemon-only/a.png"],
      }),
    ).rejects.toThrow(/not present|missing|does not exist/i);
    expect(bridge.commands.map((c) => c.method)).not.toContain("DOM.setFileInputFiles");
  });

  test("stages byte-carrying files and sets the staged paths", async () => {
    const events: unknown[] = [];
    const bridge = fakeBridge();
    const fileBridge = fakeFileBridge({ existing: [] });
    const view = fakeWebview(42);
    const host = createBrowserHost({
      pushEvent: (e) => events.push(e),
      webviewFactory: () => view,
      cdpBridge: bridge,
      fileBridge,
    });
    await host.execute({ kind: "openTab", tabId: "t1", url: "http://x/" });
    view.fire("dom-ready");
    await new Promise((r) => setTimeout(r, 0));

    const bytes = Buffer.from("payload").toString("base64");
    const result = await host.execute({
      kind: "upload",
      tabId: "t1",
      files: [{ path: "/daemon-only/a.png", bytesBase64: bytes }],
      allowMissingResult: true,
    });
    expect(result).toBeNull();
    expect(fileBridge.staged).toEqual([{ basename: "a.png", bytesBase64: bytes }]);
    const setFiles = bridge.commands.find((c) => c.method === "DOM.setFileInputFiles");
    expect(setFiles?.params?.files).toEqual(["/staging/rand/a.png"]);
  });

  test("co-located paths flow zero-copy: no staging, original paths reach the debugger", async () => {
    const events: unknown[] = [];
    const bridge = fakeBridge();
    const fileBridge = fakeFileBridge({ existing: ["/tmp/a.png"] });
    const view = fakeWebview(42);
    const host = createBrowserHost({
      pushEvent: (e) => events.push(e),
      webviewFactory: () => view,
      cdpBridge: bridge,
      fileBridge,
    });
    await host.execute({ kind: "openTab", tabId: "t1", url: "http://x/" });
    view.fire("dom-ready");
    await new Promise((r) => setTimeout(r, 0));

    const result = await host.execute({
      kind: "upload",
      tabId: "t1",
      files: ["/tmp/a.png"],
      allowMissingResult: true,
    });
    expect(result).toBeNull();
    expect(fileBridge.staged).toEqual([]);
    const setFiles = bridge.commands.find((c) => c.method === "DOM.setFileInputFiles");
    expect(setFiles?.params?.files).toEqual(["/tmp/a.png"]);
  });

  test("without a file bridge the legacy path passthrough is preserved", async () => {
    const events: unknown[] = [];
    const bridge = fakeBridge();
    const view = fakeWebview(42);
    const host = createBrowserHost({
      pushEvent: (e) => events.push(e),
      webviewFactory: () => view,
      cdpBridge: bridge,
    });
    await host.execute({ kind: "openTab", tabId: "t1", url: "http://x/" });
    view.fire("dom-ready");
    await new Promise((r) => setTimeout(r, 0));

    const result = await host.execute({
      kind: "upload",
      tabId: "t1",
      files: ["/tmp/a.png"],
      allowMissingResult: true,
    });
    expect(result).toBeNull();
    const setFiles = bridge.commands.find((c) => c.method === "DOM.setFileInputFiles");
    expect(setFiles?.params?.files).toEqual(["/tmp/a.png"]);
  });
});

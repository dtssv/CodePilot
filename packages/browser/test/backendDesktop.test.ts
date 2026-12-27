import { describe, expect, test } from "vitest";
import { createDesktopBackend, type DesktopBackendChannel, type DesktopHostEvent } from "../src/backendDesktop.js";

/** Channel double: records every command the backend sends and scripts the
 * host's responses/events, so the command protocol and generation bookkeeping
 * are pinned without a desktop process. */
class FakeChannel implements DesktopBackendChannel {
  readonly sent: Array<Record<string, unknown>> = [];
  private handlers: Array<(event: DesktopHostEvent) => void> = [];
  responses = new Map<string, unknown>();

  async send(command: Record<string, unknown>): Promise<unknown> {
    this.sent.push(command);
    const kind = command.kind as string;
    if (this.responses.has(kind)) return this.responses.get(kind);
    if (kind === "openTab") return { url: command.url ?? "about:blank", title: "" };
    if (kind === "navigate") return { url: command.url, title: "" };
    if (kind === "capture")
      return {
        pngBase64: Buffer.from([0x89, 0x50, 1, 2]).toString("base64"),
        width: 800,
        height: 600,
      };
    return null;
  }

  onEvent(handler: (event: DesktopHostEvent) => void): void {
    this.handlers.push(handler);
  }

  emit(event: DesktopHostEvent): void {
    for (const handler of this.handlers) handler(event);
  }
}

describe("desktop backend", () => {
  test("openTab assigns daemon-owned tab ids and reports state", async () => {
    const channel = new FakeChannel();
    const backend = createDesktopBackend({ channel });
    const tab = await backend.openTab({ url: "http://fixture/" });
    expect(tab.tabId).toMatch(/^tab_/);
    expect(tab.generation).toBe(1);
    const open = channel.sent.find((c) => c.kind === "openTab");
    expect(open?.tabId).toBe(tab.tabId);
    expect(open?.url).toBe("http://fixture/");
    await backend.close();
  });

  test("snapshot ships the shared extraction walker serialized for executeJavaScript", async () => {
    const channel = new FakeChannel();
    channel.responses.set("evaluate", [{ role: "button", name: "go", tag: "button", backendKey: "k1", depth: 0 }]);
    const backend = createDesktopBackend({ channel });
    const tab = await backend.openTab({ url: "http://fixture/" });
    const snap = await backend.snapshot(tab.tabId, { maxNodes: 100 });
    expect(snap.nodes[0]?.role).toBe("button");
    const evalCmd = channel.sent.find((c) => c.kind === "evaluate");
    const source = evalCmd?.source as string;
    // the extraction walker is serialized into the page, with its budget arg
    expect(source).toContain("extractInPage");
    expect(source).toContain("100");
    await backend.close();
  });

  test("click resolves fresh coordinates in-page, then sends a click at them", async () => {
    const channel = new FakeChannel();
    let evalCount = 0;
    const realSend = channel.send.bind(channel);
    channel.send = async (command: Record<string, unknown>) => {
      if (command.kind === "evaluate" && typeof command.source === "string" && (command.source as string).includes("locateInPage")) {
        evalCount += 1;
        return { found: true, x: 10, y: 20, width: 30, height: 10 };
      }
      return realSend(command);
    };
    const backend = createDesktopBackend({ channel });
    const tab = await backend.openTab({ url: "http://fixture/" });
    await backend.click(tab.tabId, "k1");
    const click = channel.sent.find((c) => c.kind === "click");
    expect(click).toBeTruthy();
    // center of the fresh box: 10+15, 20+5
    expect(click?.x).toBe(25);
    expect(click?.y).toBe(25);
    expect(evalCount).toBe(1);
    await backend.close();
  });

  test("click on a vanished element reports document_changed and never clicks", async () => {
    const channel = new FakeChannel();
    const realSend = channel.send.bind(channel);
    channel.send = async (command: Record<string, unknown>) => {
      if (command.kind === "evaluate") return { found: false, x: 0, y: 0, width: 0, height: 0 };
      return realSend(command);
    };
    const backend = createDesktopBackend({ channel });
    const tab = await backend.openTab({ url: "http://fixture/" });
    await expect(backend.click(tab.tabId, "k1")).rejects.toMatchObject({
      code: "document_changed",
    });
    expect(channel.sent.some((c) => c.kind === "click")).toBe(false);
    await backend.close();
  });

  test("host navigation events bump the generation", async () => {
    const channel = new FakeChannel();
    const backend = createDesktopBackend({ channel });
    const tab = await backend.openTab({ url: "http://fixture/" });
    expect(tab.generation).toBe(1);
    channel.emit({
      kind: "navigated",
      tabId: tab.tabId,
      url: "http://fixture/next",
    });
    const result = await backend.press(tab.tabId, "Enter");
    expect(result.generation).toBe(2);
    expect(result.url).toBe("http://fixture/next");
    await backend.close();
  });

  test("fill focuses and writes through in-page primitives", async () => {
    const channel = new FakeChannel();
    const evaluates: string[] = [];
    const realSend = channel.send.bind(channel);
    channel.send = async (command: Record<string, unknown>) => {
      if (command.kind === "evaluate") {
        evaluates.push(command.source as string);
        if ((command.source as string).includes("focusInPage")) return true;
        if ((command.source as string).includes("writeInPage")) return true;
        return null;
      }
      return realSend(command);
    };
    const backend = createDesktopBackend({ channel });
    const tab = await backend.openTab({ url: "http://fixture/" });
    await backend.fill(tab.tabId, "k1", "alice");
    expect(evaluates.some((s) => s.includes("focusInPage"))).toBe(true);
    expect(evaluates.some((s) => s.includes("writeInPage"))).toBe(true);
    await backend.close();
  });

  test("screenshot decodes the host capture into image bytes", async () => {
    const channel = new FakeChannel();
    const backend = createDesktopBackend({ channel });
    const tab = await backend.openTab({ url: "http://fixture/" });
    const image = await backend.screenshot(tab.tabId);
    expect(image.bytes[0]).toBe(0x89);
    expect(image.width).toBe(800);
    await backend.close();
  });

  test("host detach invalidates every tab", async () => {
    const channel = new FakeChannel();
    const backend = createDesktopBackend({ channel });
    const tab = await backend.openTab({ url: "http://fixture/" });
    channel.emit({ kind: "detached" });
    await expect(backend.press(tab.tabId, "Enter")).rejects.toMatchObject({
      code: "unsupported",
    });
    await backend.close();
  });

  test("close tells the host to detach exactly once", async () => {
    const channel = new FakeChannel();
    const backend = createDesktopBackend({ channel });
    await backend.openTab({ url: "http://fixture/" });
    await backend.close();
    await backend.close();
    const closes = channel.sent.filter((c) => c.kind === "closeBackend");
    expect(closes.length).toBe(1);
  });
});

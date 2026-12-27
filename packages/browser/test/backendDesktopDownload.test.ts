import { describe, expect, test } from "vitest";
import { createDesktopBackend, type DesktopBackendChannel, type DesktopHostEvent } from "../src/backendDesktop.js";

class FakeChannel implements DesktopBackendChannel {
  readonly sent: Array<Record<string, unknown>> = [];
  private handlers: Array<(event: DesktopHostEvent) => void> = [];
  failKinds = new Set<string>();

  async send(command: Record<string, unknown>): Promise<unknown> {
    this.sent.push(command);
    const kind = command.kind as string;
    if (this.failKinds.has(kind)) throw new Error(`${kind} refused`);
    if (kind === "openTab") return { url: command.url ?? "about:blank", title: "" };
    return null;
  }

  onEvent(handler: (event: DesktopHostEvent) => void): void {
    this.handlers.push(handler);
  }

  emit(event: DesktopHostEvent): void {
    for (const handler of this.handlers) handler(event);
  }
}

describe("desktop backend download capture", () => {
  test("first openTab configures the controlled download directory once", async () => {
    const channel = new FakeChannel();
    const backend = createDesktopBackend({
      channel,
      downloadDir: "/tmp/cp-dl-test",
    });
    await backend.openTab({ url: "http://fixture/" });
    await backend.openTab({ url: "http://fixture/2" });
    const configs = channel.sent.filter((c) => c.kind === "configureDownloads");
    expect(configs.length).toBe(1);
    expect(configs[0]?.dir).toBe("/tmp/cp-dl-test");
    await backend.close();
  });

  test("a configure failure degrades honestly — openTab still succeeds", async () => {
    const channel = new FakeChannel();
    channel.failKinds.add("configureDownloads");
    const backend = createDesktopBackend({
      channel,
      downloadDir: "/tmp/cp-dl-test",
    });
    const tab = await backend.openTab({ url: "http://fixture/" });
    expect(tab.tabId).toMatch(/^tab_/);
    await backend.close();
  });

  test("download events land in the owning tab's ring and are returned by downloadEntries", async () => {
    const channel = new FakeChannel();
    const backend = createDesktopBackend({
      channel,
      downloadDir: "/tmp/cp-dl-test",
    });
    const tab = await backend.openTab({ url: "http://fixture/" });
    // Entries land asynchronously now — existence probing decides between
    // zero-copy and byte pull. A real file at the path keeps this test on
    // the zero-copy lane it means to pin.
    const { writeFileSync, mkdirSync } = await import("node:fs");
    mkdirSync("/tmp/cp-dl-test", { recursive: true });
    writeFileSync("/tmp/cp-dl-test/ab12-report.csv", "x".repeat(321));
    channel.emit({
      kind: "download",
      tabId: tab.tabId,
      entry: {
        filename: "report.csv",
        path: "/tmp/cp-dl-test/ab12-report.csv",
        sizeBytes: 321,
        ts: 1,
      },
    });
    let entries: Awaited<ReturnType<typeof backend.downloadEntries>> = [];
    const deadline = Date.now() + 2000;
    while (entries.length === 0 && Date.now() < deadline) {
      entries = await backend.downloadEntries(tab.tabId);
      if (entries.length === 0) await new Promise((r) => setTimeout(r, 20));
    }
    expect(entries.length).toBe(1);
    expect(entries[0]?.filename).toBe("report.csv");
    expect(entries[0]?.path).toBe("/tmp/cp-dl-test/ab12-report.csv");
    expect(entries[0]?.sizeBytes).toBe(321);
    await backend.close();
  });

  test("navigation clears the download ring, matching the cross-backend semantics", async () => {
    const channel = new FakeChannel();
    const backend = createDesktopBackend({
      channel,
      downloadDir: "/tmp/cp-dl-test",
    });
    const tab = await backend.openTab({ url: "http://fixture/" });
    channel.emit({
      kind: "download",
      tabId: tab.tabId,
      entry: { filename: "gone.csv", path: "/x", sizeBytes: 1, ts: 1 },
    });
    channel.emit({
      kind: "navigated",
      tabId: tab.tabId,
      url: "http://fixture/next",
    });
    const entries = await backend.downloadEntries(tab.tabId);
    expect(entries.length).toBe(0);
    await backend.close();
  });

  test("advertises download capability", async () => {
    const channel = new FakeChannel();
    const backend = createDesktopBackend({ channel });
    expect(backend.capabilities().download).toBe(true);
    await backend.close();
  });

  test("a default controlled dir is allocated when none is configured", async () => {
    const channel = new FakeChannel();
    const backend = createDesktopBackend({ channel });
    await backend.openTab({ url: "http://fixture/" });
    const configs = channel.sent.filter((c) => c.kind === "configureDownloads");
    expect(configs.length).toBe(1);
    expect(typeof configs[0]?.dir).toBe("string");
    expect(configs[0]?.dir?.length ?? 0).toBeGreaterThan(0);
    await backend.close();
  });
});

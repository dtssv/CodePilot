import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createDesktopBackend, type DesktopBackendChannel, type DesktopHostEvent } from "../src/backend-desktop.js";
import { rmSync } from "node:fs";

class FakeChannel implements DesktopBackendChannel {
  readonly sent: Array<Record<string, unknown>> = [];
  private handlers: Array<(event: DesktopHostEvent) => void> = [];
  responses = new Map<string, unknown>();
  /** Scripted per-evaluate-source responses, matched by substring. */
  evaluateScript = new Map<string, unknown>();

  async send(command: Record<string, unknown>): Promise<unknown> {
    this.sent.push(command);
    const kind = command.kind as string;
    if (kind === "evaluate") {
      const source = String(command.source ?? "");
      for (const [needle, value] of this.evaluateScript) {
        if (source.includes(needle)) return value;
      }
      return null;
    }
    if (this.responses.has(kind)) return this.responses.get(kind);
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

const dirs: string[] = [];
function fixtureFile(name: string, bytes = 16): string {
  const dir = dirs[0] ?? (dirs[0] = mkdtempSync(join(tmpdir(), "cp-ul-test-")));
  const p = join(dir, name);
  writeFileSync(p, "x".repeat(bytes));
  return p;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("desktop backend upload", () => {
  test("validates paths, marks in-page, and sends the upload command with absolute paths", async () => {
    const channel = new FakeChannel();
    channel.evaluateScript.set("__cpRefs", "ok");
    const backend = createDesktopBackend({ channel });
    const tab = await backend.openTab({ url: "http://fixture/" });
    const file = fixtureFile("a.png");

    await backend.upload(tab.tabId, "k1", [file]);

    const upload = channel.sent.find((c) => c.kind === "upload");
    expect(upload).toBeDefined();
    expect(upload?.tabId).toBe(tab.tabId);
    expect(upload?.files).toEqual([{ path: file }]);
    // The in-page mark precedes the privileged file-set, and the unmark
    // follows it — the attribute must never be left behind.
    const evaluates = channel.sent.filter((c) => c.kind === "evaluate").map((c) => String(c.source));
    expect(evaluates.some((s) => s.includes("data-cp-upload-target") && s.includes("__cpRefs"))).toBe(true);
    const uploadIdx = channel.sent.indexOf(upload!);
    const markIdx = channel.sent.findIndex((c) => c.kind === "evaluate" && String(c.source).includes("__cpRefs"));
    expect(markIdx).toBeGreaterThanOrEqual(0);
    expect(markIdx).toBeLessThan(uploadIdx);
    await backend.close();
  });

  test("unmarks even when the upload command fails", async () => {
    const channel = new FakeChannel();
    channel.evaluateScript.set("__cpRefs", "ok");
    channel.responses.set("upload", Promise.reject(new Error("host boom")));
    // send() must actually throw for rejection scripting — adapt: use a throwing responder.
    channel.responses.delete("upload");
    const realSend = channel.send.bind(channel);
    channel.send = async (command: Record<string, unknown>) => {
      if (command.kind === "upload") throw new Error("host boom");
      return realSend(command);
    };
    const backend = createDesktopBackend({ channel });
    const tab = await backend.openTab({ url: "http://fixture/" });
    const file = fixtureFile("a.png");

    await expect(backend.upload(tab.tabId, "k1", [file])).rejects.toThrow("host boom");
    const evaluates = channel.sent.filter((c) => c.kind === "evaluate").map((c) => String(c.source));
    // Two evaluates: the mark and the unmark — the second removes the attribute.
    expect(evaluates.length).toBeGreaterThanOrEqual(2);
    expect(evaluates[evaluates.length - 1]).toContain("removeAttribute");
    await backend.close();
  });

  test("maps a missing element to document_changed with fresh-snapshot guidance", async () => {
    const channel = new FakeChannel();
    channel.evaluateScript.set("__cpRefs", "missing");
    const backend = createDesktopBackend({ channel });
    const tab = await backend.openTab({ url: "http://fixture/" });
    const file = fixtureFile("a.png");

    await expect(backend.upload(tab.tabId, "k1", [file])).rejects.toThrow(/fresh snapshot/);
    // No privileged command may leave the daemon when the element is gone.
    expect(channel.sent.some((c) => c.kind === "upload")).toBe(false);
    await backend.close();
  });

  test("rejects non-file-input elements before any command", async () => {
    const channel = new FakeChannel();
    channel.evaluateScript.set("__cpRefs", "not-file");
    const backend = createDesktopBackend({ channel });
    const tab = await backend.openTab({ url: "http://fixture/" });
    const file = fixtureFile("a.png");

    await expect(backend.upload(tab.tabId, "k1", [file])).rejects.toThrow(/not a file input/);
    expect(channel.sent.some((c) => c.kind === "upload")).toBe(false);
    await backend.close();
  });

  test("rejects unreadable paths daemon-side before touching the host", async () => {
    const channel = new FakeChannel();
    const backend = createDesktopBackend({ channel });
    const tab = await backend.openTab({ url: "http://fixture/" });

    await expect(backend.upload(tab.tabId, "k1", ["/definitely/not/here.png"])).rejects.toThrow(/not a readable file/);
    // Only tab-opening traffic — no evaluate marking, no privileged command.
    expect(channel.sent.every((c) => c.kind === "openTab" || c.kind === "configureDownloads")).toBe(true);
    await backend.close();
  });

  test("advertises upload capability", async () => {
    const channel = new FakeChannel();
    const backend = createDesktopBackend({ channel });
    expect(backend.capabilities().upload).toBe(true);
    await backend.close();
  });
});

describe("desktop backend upload byte transport retry", () => {
  test("a missing-result triggers a byte-carrying second round with the file content", async () => {
    const channel = new FakeChannel();
    channel.evaluateScript.set("__cpRefs", "ok");
    const backend = createDesktopBackend({ channel });
    const tab = await backend.openTab({ url: "http://fixture/" });
    const file = fixtureFile("a.png", 24);
    const content = Buffer.from("x".repeat(24)).toString("base64");
    // First round answers missing for this file.
    let rounds = 0;
    const realSend = channel.send.bind(channel);
    channel.send = async (command: Record<string, unknown>) => {
      if (command.kind === "upload") {
        channel.sent.push(command);
        rounds += 1;
        return rounds === 1 ? { missing: [file] } : null;
      }
      return realSend(command);
    };

    await backend.upload(tab.tabId, "k1", [file]);

    const uploads = channel.sent.filter((c) => c.kind === "upload");
    expect(uploads.length).toBe(2);
    const round1Files = uploads[0]?.files as Array<{ path: string; bytesBase64?: string }>;
    expect(round1Files[0]?.path).toBe(file);
    expect(round1Files[0]?.bytesBase64).toBeUndefined();
    const round2Files = uploads[1]?.files as Array<{ path: string; bytesBase64?: string }>;
    expect(round2Files[0]?.bytesBase64).toBe(content);
    expect(uploads[0]?.allowMissingResult).toBe(true);
    await backend.close();
  });

  test("files beyond the inline transport cap fail honestly without a second round", async () => {
    const channel = new FakeChannel();
    channel.evaluateScript.set("__cpRefs", "ok");
    const big = fixtureFile("big.bin", 21 * 1024 * 1024);
    const realSend = channel.send.bind(channel);
    channel.send = async (command: Record<string, unknown>) => {
      if (command.kind === "upload") {
        channel.sent.push(command);
        return { missing: [big] };
      }
      return realSend(command);
    };
    const backend = createDesktopBackend({ channel });
    const tab = await backend.openTab({ url: "http://fixture/" });

    await expect(backend.upload(tab.tabId, "k1", [big])).rejects.toThrow(/transport cap|too large|20 ?MB/i);
    const uploads = channel.sent.filter((c) => c.kind === "upload");
    expect(uploads.length).toBe(1);
    await backend.close();
  });

  test("a still-missing second round surfaces an honest error", async () => {
    const channel = new FakeChannel();
    channel.evaluateScript.set("__cpRefs", "ok");
    const file = fixtureFile("a.png");
    const realSend = channel.send.bind(channel);
    channel.send = async (command: Record<string, unknown>) => {
      if (command.kind === "upload") {
        channel.sent.push(command);
        return { missing: [file] };
      }
      return realSend(command);
    };
    const backend = createDesktopBackend({ channel });
    const tab = await backend.openTab({ url: "http://fixture/" });

    await expect(backend.upload(tab.tabId, "k1", [file])).rejects.toThrow(/could not be staged|still missing|not present/i);
    await backend.close();
  });
});

describe("desktop backend download byte pull", () => {
  test("a host-local path absent on the daemon is pulled byte-exact and the entry path rewritten", async () => {
    const channel = new FakeChannel();
    const realSend = channel.send.bind(channel);
    channel.send = async (command: Record<string, unknown>) => {
      if (command.kind === "readFileBytes") {
        return { bytesBase64: Buffer.from("pulled-payload").toString("base64") };
      }
      return realSend(command);
    };
    const dlDir = mkdtempSync(join(tmpdir(), "cp-dl-out-"));
    dirs.push(dlDir);
    const backend = createDesktopBackend({ channel, downloadDir: dlDir });
    const tab = await backend.openTab({ url: "http://fixture/" });

    channel.emit({
      kind: "download",
      tabId: tab.tabId,
      entry: { filename: "a.bin", path: "/desktop-only/a.bin", sizeBytes: 13, ts: 1 },
    });
    // The pull is asynchronous — the entry appears once bytes land.
    const deadline = Date.now() + 2000;
    let entries: Array<{ path: string; failure?: string }> = [];
    while (Date.now() < deadline) {
      entries = (await backend.downloadEntries(tab.tabId)) as never;
      if (entries.length > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(entries.length).toBe(1);
    expect(entries[0]?.path).not.toBe("/desktop-only/a.bin");
    expect(entries[0]?.path.startsWith(dlDir)).toBe(true);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(entries[0]!.path, "utf8")).toBe("pulled-payload");
    await backend.close();
  });

  test("a path that exists daemon-side is used zero-copy with no read command", async () => {
    const channel = new FakeChannel();
    const dlDir = mkdtempSync(join(tmpdir(), "cp-dl-out-"));
    dirs.push(dlDir);
    const local = fixtureFile("present.bin", 8);
    const backend = createDesktopBackend({ channel, downloadDir: dlDir });
    const tab = await backend.openTab({ url: "http://fixture/" });

    channel.emit({ kind: "download", tabId: tab.tabId, entry: { filename: "present.bin", path: local, sizeBytes: 8, ts: 1 } });
    const deadline = Date.now() + 1000;
    let entries: Array<{ path: string }> = [];
    while (Date.now() < deadline) {
      entries = (await backend.downloadEntries(tab.tabId)) as never;
      if (entries.length > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(entries[0]?.path).toBe(local);
    expect(channel.sent.some((c) => c.kind === "readFileBytes")).toBe(false);
    await backend.close();
  });

  test("oversized remote files land an honestly annotated entry without a pull", async () => {
    const channel = new FakeChannel();
    const dlDir = mkdtempSync(join(tmpdir(), "cp-dl-out-"));
    dirs.push(dlDir);
    const backend = createDesktopBackend({ channel, downloadDir: dlDir });
    const tab = await backend.openTab({ url: "http://fixture/" });

    channel.emit({
      kind: "download",
      tabId: tab.tabId,
      entry: { filename: "big.bin", path: "/desktop-only/big.bin", sizeBytes: 21 * 1024 * 1024, ts: 1 },
    });
    const deadline = Date.now() + 1000;
    let entries: Array<{ path: string; failure?: string }> = [];
    while (Date.now() < deadline) {
      entries = (await backend.downloadEntries(tab.tabId)) as never;
      if (entries.length > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(entries.length).toBe(1);
    expect(entries[0]?.failure ?? "").toMatch(/transport cap|remote|desktop/i);
    expect(channel.sent.some((c) => c.kind === "readFileBytes")).toBe(false);
    await backend.close();
  });
});

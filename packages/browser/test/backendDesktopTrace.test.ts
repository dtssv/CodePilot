import { describe, expect, test } from "vitest";
import { createDesktopBackend, type DesktopBackendChannel, type DesktopHostEvent } from "../src/backendDesktop.js";
import { parseZip } from "./zipTestUtil.js";

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const SNAPSHOT_NODES = [{ role: "link", name: "fixture", tag: "a", backendKey: "k1", depth: 0 }];

class FakeChannel implements DesktopBackendChannel {
  readonly sent: Array<Record<string, unknown>> = [];
  private handlers: Array<(event: DesktopHostEvent) => void> = [];
  /** When true the capture command answers without png bytes — a host failure. */
  captureFails = false;

  async send(command: Record<string, unknown>): Promise<unknown> {
    this.sent.push(command);
    const kind = command.kind as string;
    if (kind === "openTab") return { url: command.url ?? "about:blank", title: "" };
    if (kind === "capture") {
      if (this.captureFails) return null;
      return {
        pngBase64: Buffer.from(PNG_BYTES).toString("base64"),
        width: 4,
        height: 4,
      };
    }
    if (kind === "evaluate") {
      const source = String(command.source ?? "");
      if (source.includes("submitsForm")) return SNAPSHOT_NODES;
      if (source.includes("getBoundingClientRect")) return { found: true, x: 1, y: 2, width: 10, height: 10 };
      return null;
    }
    return null;
  }

  onEvent(handler: (event: DesktopHostEvent) => void): void {
    this.handlers.push(handler);
  }

  emit(event: DesktopHostEvent): void {
    for (const handler of this.handlers) handler(event);
  }
}

function zipEntries(zip: Uint8Array) {
  const entries = parseZip(zip);
  return {
    entries,
    byName: new Map(entries.map((e) => [e.name, e])),
    textOf(name: string) {
      const e = entries.find((x) => x.name === name);
      if (!e) throw new Error(`missing archive entry ${name}`);
      return Buffer.from(e.bytes).toString("utf8");
    },
  };
}

function timelineOf(zip: Uint8Array): Array<Record<string, unknown>> {
  const { textOf } = zipEntries(zip);
  return textOf("timeline.jsonl")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
}

describe("desktop backend trace capture", () => {
  test("start → actions → stop yields a forensic zip with ordered timeline and state captures", async () => {
    const channel = new FakeChannel();
    const backend = createDesktopBackend({ channel });
    // A tab open before recording starts is the baseline the first action's
    // post-state diffs against — the real usage shape: open, then record the
    // risky sequence.
    await backend.openTab({ url: "http://fixture/base" });
    await backend.traceStart();
    const tab = await backend.openTab({ url: "http://fixture/" });
    await backend.click(tab.tabId, "k1");
    const zip = await backend.traceStop();

    const { byName, textOf } = zipEntries(zip);
    expect(byName.has("manifest.json")).toBe(true);
    const manifest = JSON.parse(textOf("manifest.json"));
    expect(manifest.format).toBe("codepilot-desktop-trace");
    expect(manifest.version).toBe(1);
    expect(typeof manifest.startedAt).toBe("number");
    expect(typeof manifest.stoppedAt).toBe("number");

    const timeline = timelineOf(zip);
    // Initial state capture at start, then each mutation action followed by
    // the state it produced — the alternating spine of the forensic record.
    const kinds = timeline.map((e) => e.type);
    expect(kinds[0]).toBe("state");
    expect((timeline[0] as { trigger: string }).trigger).toBe("start");
    expect(kinds).toContain("action");
    const actions = timeline.filter((e) => e.type === "action") as Array<{
      action: string;
    }>;
    expect(actions.map((a) => a.action)).toEqual(["openTab", "click"]);
    // Every action is followed by a state capture on the same tab.
    for (let i = 0; i < timeline.length; i++) {
      const e = timeline[i] as { type: string };
      if (e.type === "action" && (timeline[i] as { action: string }).action !== "closeTab") {
        expect((timeline[i + 1] as { type: string } | undefined)?.type).toBe("state");
      }
    }
    // Sequence numbers strictly increase along the timeline.
    const seqs = timeline.map((e) => e.seq as number);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect(new Set(seqs).size).toBe(seqs.length);

    // State captures reference real snapshot + screenshot payloads.
    const states = timeline.filter((e) => e.type === "state") as Array<{
      snapshotFile: string;
      screenshotFile: string;
    }>;
    expect(states.length).toBeGreaterThanOrEqual(3);
    for (const s of states) {
      expect(byName.has(s.snapshotFile)).toBe(true);
      expect(byName.has(s.screenshotFile)).toBe(true);
      const shot = byName.get(s.screenshotFile)!;
      expect(Buffer.from(shot.bytes).equals(Buffer.from(PNG_BYTES))).toBe(true);
      const snap = JSON.parse(Buffer.from(byName.get(s.snapshotFile)!.bytes).toString("utf8"));
      expect(snap.nodes).toEqual(SNAPSHOT_NODES);
    }
  });

  test("passive host navigations land on the timeline", async () => {
    const channel = new FakeChannel();
    const backend = createDesktopBackend({ channel });
    await backend.traceStart();
    const tab = await backend.openTab({ url: "http://fixture/" });
    channel.emit({
      kind: "navigated",
      tabId: tab.tabId,
      url: "http://fixture/away",
    });
    const zip = await backend.traceStop();
    const timeline = timelineOf(zip);
    const nav = timeline.find((e) => e.type === "navigated") as { url: string } | undefined;
    expect(nav?.url).toBe("http://fixture/away");
  });

  test("network and console rings are archived per tab", async () => {
    const channel = new FakeChannel();
    const backend = createDesktopBackend({ channel });
    await backend.traceStart();
    const tab = await backend.openTab({ url: "http://fixture/" });
    channel.emit({
      kind: "network",
      tabId: tab.tabId,
      entry: {
        method: "GET",
        url: "http://fixture/x",
        resourceType: "document",
        status: 200,
        ts: 1,
      },
    });
    channel.emit({
      kind: "console",
      tabId: tab.tabId,
      level: "warn",
      text: "fixture-warn",
    });
    const zip = await backend.traceStop();
    const { byName, textOf } = zipEntries(zip);
    expect(byName.has("network.jsonl")).toBe(true);
    expect(byName.has("console.jsonl")).toBe(true);
    expect(textOf("network.jsonl")).toContain("http://fixture/x");
    expect(textOf("console.jsonl")).toContain("fixture-warn");
  });

  test("a capture failure degrades the timeline entry, never the action itself", async () => {
    const channel = new FakeChannel();
    const backend = createDesktopBackend({ channel });
    await backend.traceStart();
    const tab = await backend.openTab({ url: "http://fixture/" });
    channel.captureFails = true;
    // Click must still succeed — tracing is observability and may never break
    // the operation it observes.
    await backend.click(tab.tabId, "k1");
    const zip = await backend.traceStop();
    const timeline = timelineOf(zip);
    const degraded = timeline.filter((e) => e.type === "state" && typeof e.captureError === "string");
    expect(degraded.length).toBeGreaterThanOrEqual(1);
  });

  test("double start and stop-without-start fail honestly", async () => {
    const channel = new FakeChannel();
    const backend = createDesktopBackend({ channel });
    await expect(backend.traceStop()).rejects.toThrow(/no trace recording/);
    await backend.traceStart();
    await expect(backend.traceStart()).rejects.toThrow(/already/);
    await backend.traceStop();
  });

  test("the desktop capability matrix advertises trace once implemented", async () => {
    const channel = new FakeChannel();
    const backend = createDesktopBackend({ channel });
    expect(backend.capabilities().trace).toBe(true);
  });
});

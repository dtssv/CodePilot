import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionSnapshot, sessionSetLabelImpl, type HistoryHost, type LabelHost } from "../src/sessionHistory.js";
import { listSnapshots } from "@codepilot/session-store/snapshots.js";

describe("sessionSnapshot", () => {
  it("records a snapshot even when nothing has been touched yet", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-histsnap-"));
    try {
      const host = {
        cwd,
        id: "sess-empty",
        undoState: { touchedFiles: () => [] },
      } as unknown as HistoryHost;
      const id = await sessionSnapshot(host, "empty-boundary");
      expect(id).toBeTruthy();
      const listed = await listSnapshots(cwd, { sessionId: "sess-empty" });
      expect(listed.map((s) => s.id)).toContain(id);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("sessionSetLabelImpl", () => {
  function host(nodes: string[], readOnly = false): LabelHost & { persisted: unknown[] } {
    const persisted: unknown[] = [];
    return {
      readOnly,
      persisted,
      history: {
        getBranchTree: () => ({ nodes: new Map(nodes.map((n) => [n, {}])) }),
      },
      persistEvent: async (e: unknown) => {
        persisted.push(e);
      },
    } as unknown as LabelHost & { persisted: unknown[] };
  }

  it("persists a label control event for a known node", async () => {
    const h = host(["n1"]);
    await sessionSetLabelImpl(h, "n1", "checkpoint");
    expect(h.persisted).toHaveLength(1);
    expect(h.persisted[0]).toMatchObject({
      type: "label",
      targetNodeId: "n1",
      label: "checkpoint",
    });
  });

  it("rejects unknown nodes and read-only sessions", async () => {
    await expect(sessionSetLabelImpl(host(["n1"]), "ghost", "x")).rejects.toThrow(/not found/);
    await expect(sessionSetLabelImpl(host(["n1"], true), "n1", "x")).rejects.toThrow(/read-only/);
  });
});

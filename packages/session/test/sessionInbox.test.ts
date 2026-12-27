import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  loadSessionInbox,
  reconcileClaimedFollowUps,
  reconcileClaimedSteering,
  saveSessionInbox,
  clearSessionInbox,
  inboxSidecarPath,
} from "@codepilot/session/sessionInbox.js";

describe("session inbox sidecar", () => {
  it("round-trips user steers and follow-ups; drops system steers on load", async () => {
    const prev = process.env.HOME;
    const home = mkdtempSync(join(tmpdir(), "cp-inbox-"));
    process.env.HOME = home;
    try {
      const id = "2026-01-01T00-00-00-000Z_testinbox";
      await saveSessionInbox(id, {
        steering: [
          { source: "user", text: "fix the approach", delivery: "steer" },
          { source: "system", text: "job done", delivery: "steer" },
        ],
        followUps: [
          {
            id: "fu_1",
            text: "after this",
            queuedAt: 1,
            preparing: true,
            preparedText: "prepared after this",
          },
        ],
        claimedFollowUps: [{ id: "fu_0", text: "claimed", queuedAt: 0, claimedAt: 2 }],
      });
      expect(existsSync(inboxSidecarPath(id))).toBe(true);
      const loaded = await loadSessionInbox(id);
      expect(loaded.steering).toEqual([{ source: "user", text: "fix the approach", delivery: "steer" }]);
      expect(loaded.followUps).toEqual([
        {
          id: "fu_1",
          text: "after this",
          queuedAt: 1,
          preparedText: "prepared after this",
        },
      ]);
      expect(loaded.claimedFollowUps).toEqual([{ id: "fu_0", text: "claimed", queuedAt: 0, claimedAt: 2 }]);

      await saveSessionInbox(id, { steering: [], followUps: [] });
      expect(existsSync(inboxSidecarPath(id))).toBe(false);
      await clearSessionInbox(id);
    } finally {
      process.env.HOME = prev;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not drop attachment-only input as empty text", async () => {
    const prev = process.env.HOME;
    const home = mkdtempSync(join(tmpdir(), "cp-inbox-"));
    process.env.HOME = home;
    try {
      const id = "2026-01-01T00-00-00-000Z_attachmentinbox";
      const image = { mediaType: "image/png", base64: "aGVsbG8=" };
      await saveSessionInbox(id, {
        steering: [{ source: "user", text: "", images: [image], delivery: "steer" }],
        followUps: [{ id: "fu_img", text: "", images: [image], queuedAt: 1 }],
      });
      expect(existsSync(inboxSidecarPath(id))).toBe(true);
      const loaded = await loadSessionInbox(id);
      expect(loaded.steering[0]?.images).toHaveLength(1);
      expect(loaded.followUps[0]?.id).toBe("fu_img");
      expect(loaded.followUps[0]?.images).toHaveLength(1);
    } finally {
      process.env.HOME = prev;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("drops a claimed follow-up whose user event reached the JSONL", () => {
    const reconciled = reconcileClaimedFollowUps(
      {
        version: 1,
        steering: [],
        followUps: [],
        claimedFollowUps: [{ id: "fu_1", text: "consumed", queuedAt: 1, claimedAt: 2 }],
        claimedSteering: [],
      },
      [
        {
          type: "message",
          id: "m1",
          role: "user",
          content: [{ type: "text", text: "consumed" }],
          inboxItemId: "fu_1",
        },
      ],
    );
    expect(reconciled.followUps).toEqual([]);
    expect(reconciled.claimedFollowUps).toEqual([]);
    expect(reconciled.changed).toBe(true);
  });

  it("requeues a claimed follow-up that never reached the JSONL", () => {
    const reconciled = reconcileClaimedFollowUps(
      {
        version: 1,
        steering: [],
        followUps: [{ id: "fu_2", text: "later", queuedAt: 2 }],
        claimedFollowUps: [{ id: "fu_1", text: "lost before write", queuedAt: 1, claimedAt: 3 }],
        claimedSteering: [],
      },
      [],
    );
    expect(reconciled.followUps.map((i) => i.id)).toEqual(["fu_1", "fu_2"]);
    expect(reconciled.followUps[0]).not.toHaveProperty("claimedAt");
    expect(reconciled.claimedFollowUps).toEqual([]);
  });

  it("drops a claimed user steer whose transcript event reached the JSONL", () => {
    const reconciled = reconcileClaimedSteering(
      {
        version: 1,
        steering: [],
        followUps: [],
        claimedFollowUps: [],
        claimedSteering: [
          {
            id: "st_1",
            source: "user",
            text: "correct course",
            delivery: "steer",
            claimedAt: 2,
          },
        ],
      },
      [
        {
          type: "message",
          id: "m1",
          role: "user",
          content: [{ type: "text", text: "correct course" }],
          steer: true,
          inboxItemId: "st_1",
        },
      ],
    );
    expect(reconciled.steering).toEqual([]);
    expect(reconciled.claimedSteering).toEqual([]);
    expect(reconciled.changed).toBe(true);
  });

  it("requeues a claimed user steer that never reached the JSONL", () => {
    const reconciled = reconcileClaimedSteering(
      {
        version: 1,
        steering: [{ id: "st_2", source: "user", text: "later", delivery: "steer" }],
        followUps: [],
        claimedFollowUps: [],
        claimedSteering: [
          {
            id: "st_1",
            source: "user",
            text: "lost before write",
            delivery: "steer",
            claimedAt: 3,
          },
        ],
      },
      [],
    );
    expect(reconciled.steering.map((i) => i.id)).toEqual(["st_1", "st_2"]);
    expect(reconciled.steering[0]).not.toHaveProperty("claimedAt");
    expect(reconciled.claimedSteering).toEqual([]);
  });
});

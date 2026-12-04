import { describe, expect, it } from "vitest";

import { pendingSystemNotices } from "../src/session/systemNotices.js";
import type { Event } from "../src/types.js";

function notice(id: string, text = `notice ${id}`): Event {
  return { type: "system_notice", id, kind: "test", text };
}

function request(ok: boolean, systemNoticeIds?: string[]): Event {
  return {
    type: "request",
    startedAt: 1,
    finishedAt: 2,
    durationMs: 1,
    ok,
    ...(systemNoticeIds ? { systemNoticeIds } : {}),
  };
}

describe("pendingSystemNotices", () => {
  it("returns persisted notices in first-write order", () => {
    expect(pendingSystemNotices([notice("a"), notice("b")]).map((n) => n.id)).toEqual(["a", "b"]);
  });

  it("acks notices carried by a successful request", () => {
    expect(pendingSystemNotices([
      notice("a"),
      notice("b"),
      request(true, ["a"]),
    ]).map((n) => n.id)).toEqual(["b"]);
  });

  it("does not ack notices carried by a failed request", () => {
    expect(pendingSystemNotices([
      notice("a"),
      request(false, ["a"]),
    ]).map((n) => n.id)).toEqual(["a"]);
  });

  it("ignores request rows that name no notices", () => {
    expect(pendingSystemNotices([
      notice("a"),
      request(true),
    ]).map((n) => n.id)).toEqual(["a"]);
  });

  it("does not ack a notice from a receipt that precedes it", () => {
    expect(pendingSystemNotices([
      request(true, ["a"]),
      notice("a"),
    ]).map((n) => n.id)).toEqual(["a"]);
  });

  it("acks when any successful receipt follows the notice", () => {
    expect(pendingSystemNotices([
      request(true, ["a"]),
      notice("a"),
      request(true, ["a"]),
    ])).toEqual([]);
  });

  it("folds duplicate notice ids to the first copy", () => {
    const rows = pendingSystemNotices([
      notice("a", "first"),
      notice("a", "duplicate"),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.text).toBe("first");
  });
});

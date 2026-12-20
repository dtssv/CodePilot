import { describe, expect, it } from "vitest";
import type { Event } from "../src/types.js";
import { adoptNativeCompactionWindow } from "../src/session/nativeCompaction.js";

function host() {
  return {
    events: [] as Event[],
    nativeCompactionWindow: undefined as { coversMessages: number; items: unknown[] } | undefined,
    notify(): void {},
    async persistEvent(): Promise<void> {},
  };
}

describe("provider-native compaction diagnostics", () => {
  it("records an adoption diagnostic instead of silently dropping a malformed window", () => {
    const h = host();
    adoptNativeCompactionWindow(h, { type: "compaction", id: "cmp_bad" }, 12);
    expect(h.nativeCompactionWindow).toBeUndefined();
    const diagnostic = h.events.find((e) => e.type === "compaction_diagnostic");
    expect(diagnostic).toMatchObject({
      trigger: "native",
      phase: "adoption",
      implementation: "provider-native",
      cachePreserved: true,
    });
    expect((diagnostic as { reason?: string })?.reason).toContain("missing");
  });

  it("records a successful provider-native adoption without transcript content", () => {
    const h = host();
    const messages = [{ role: "user", content: "compressed window" }];
    adoptNativeCompactionWindow(h, { type: "compaction", messages }, 12);
    expect(h.nativeCompactionWindow).toEqual({ coversMessages: 12, items: messages });
    const diagnostic = h.events.find((e) => e.type === "compaction_diagnostic");
    expect(diagnostic).toMatchObject({
      trigger: "native",
      phase: "adoption",
      implementation: "provider-native",
      cachePreserved: true,
    });
    expect((diagnostic as { reason?: string })?.reason).toContain("12");
    expect(JSON.stringify(diagnostic)).not.toContain("compressed window");
  });
});

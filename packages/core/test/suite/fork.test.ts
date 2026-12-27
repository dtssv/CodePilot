// Behavior-level fork coverage: a real session accumulates turns, fork()
// produces an independent child truncated at the cutoff — the parent is
// untouched and the child persists its origin.

import { describe, expect, it } from "vitest";
import { bootHarness } from "./harness.js";
import { applyCodeModeStoreWrites, readCodeModeStore } from "@codepilot/tools/codeModeStore.js";

describe("session fork behavior", () => {
  it("forked child inherits events before the cutoff only", async () => {
    const h = await bootHarness([
      { type: "text", text: "first answer" },
      { type: "text", text: "second answer" },
    ]);
    try {
      await h.prompt("first question");
      await h.prompt("second question");
      const total = h.session.history.getEvents().length;
      expect(total).toBeGreaterThan(0);
      // Fork before the second user message: find its index.
      const events = h.session.history.getEvents();
      let secondUserIdx = -1;
      let seen = 0;
      for (let i = 0; i < events.length; i++) {
        const e = events[i]!;
        if (e.type === "message" && (e as { role?: string }).role === "user") {
          seen += 1;
          if (seen === 2) {
            secondUserIdx = i;
            break;
          }
        }
      }
      expect(secondUserIdx).toBeGreaterThan(0);
      const forked = await h.session.history.fork(secondUserIdx);
      try {
        const childUsers = forked.history
          .getEvents()
          .filter((e) => e.type === "message" && (e as { role?: string }).role === "user")
          .map((e) => {
            const content = (e as { content?: unknown }).content;
            return Array.isArray(content)
              ? content
                  .filter((c): c is { type: "text"; text: string } => (c as { type?: string }).type === "text")
                  .map((c) => c.text)
                  .join("\n")
              : "";
          });
        expect(childUsers).toContain("first question");
        expect(childUsers).not.toContain("second question");
        // The parent still holds both.
        expect(h.userTexts()).toContain("first question");
        expect(h.userTexts()).toContain("second question");
      } finally {
        await forked.lifecycle.dispose().catch(() => undefined);
      }
    } finally {
      await h.dispose();
    }
  }, 30_000);

  it("forked child inherits the parent's codemode store", async () => {
    const h = await bootHarness([{ type: "text", text: "answer" }]);
    try {
      await h.prompt("question");
      // The parent session's script store carries values written by codemode
      // executions; a fork must start the child from those values.
      await applyCodeModeStoreWrites(h.session.cwd, h.session.id, { analysis: { rows: 7 } }, []);
      const forked = await h.session.history.fork();
      try {
        const childStore = await readCodeModeStore(forked.cwd, forked.id);
        expect(childStore).toEqual({ analysis: { rows: 7 } });
        // Divergent writes stay per-branch: writing in the child does not
        // leak back into the parent's store.
        await applyCodeModeStoreWrites(forked.cwd, forked.id, { childOnly: true }, []);
        const parentStore = await readCodeModeStore(h.session.cwd, h.session.id);
        expect(parentStore.childOnly).toBeUndefined();
      } finally {
        await forked.lifecycle.dispose().catch(() => undefined);
      }
    } finally {
      await h.dispose();
    }
  }, 30_000);
});

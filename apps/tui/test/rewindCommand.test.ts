import { describe, expect, it } from "vitest";
import { faceify } from "./sessionFake.js";
import { handleRewind } from "../src/ui/app/handlersHistory.js";
import type { SlashCommandHost } from "../src/ui/app/slashTypes.js";

describe("handleRewind", () => {
  it("delegates the requested message and file mode to the session rewind semantics", async () => {
    const calls: Array<{ messageId: string; opts: { files: boolean } }> = [];
    const actions: unknown[] = [];
    const epochs: number[] = [];
    const session = faceify({
      rewindTargets: () => [{ messageId: "m2", text: "second", ts: 1 }],
      rewindConversation: async (messageId: string, opts: { files: boolean }) => {
        calls.push({ messageId, opts });
        return {
          messageId,
          text: "second",
          turns: 1,
          restored: [],
          deleted: [],
        };
      },
    });
    const host = {
      session,
      dispatch: (action: unknown) => actions.push(action),
      setHistoryEpoch: (update: number | ((n: number) => number)) => {
        epochs.push(typeof update === "function" ? update(0) : update);
      },
      setSelectOverlay: () => undefined,
    } as unknown as SlashCommandHost;

    await handleRewind({ kind: "rewind", count: 1, files: false }, host);

    expect(calls).toEqual([{ messageId: "m2", opts: { files: false } }]);
    expect(epochs).toEqual([1]);
    expect(actions).toContainEqual({ type: "clear" });
    expect(actions).toContainEqual({ type: "set-input", value: "second" });
  });
});

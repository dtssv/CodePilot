import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSession, getSessionsDir } from "@codepilot/session/session.js";
import type { Event } from "../src/types.js";
import { ScriptedChatProvider, textTurn } from "./helpers/sessionTestkit.js";

const tempHome = process.env.HOME ?? tmpdir();

describe("full-history fork request projection", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "fork-projection-work-"));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("marks and artifact-snapshots raw inherited history on the first child request", async () => {
    const parentId = "fork-projection-parent";
    const parentPath = join(getSessionsDir(), `${parentId}.jsonl`);
    const lines = [
      {
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "old question" }],
      },
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: "old answer" }],
      },
      {
        type: "compaction",
        summary: "parent summary",
        kind: "summary",
        keepFrom: 3,
      },
      {
        type: "message",
        id: "u2",
        role: "user",
        content: [{ type: "text", text: "new question" }],
      },
    ];
    mkdirSync(getSessionsDir(), { recursive: true });
    writeFileSync(parentPath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf-8");

    const parent = await createSession({ cwd: workDir, sessionId: parentId });
    await parent.lifecycle.dispose();

    const provider = new ScriptedChatProvider([textTurn("child answer")]);
    const child = await createSession({
      cwd: workDir,
      sessionId: "fork-projection-child",
      provider,
      config: { permissionMode: "yolo" },
      forkedFrom: { sessionId: parentId, fullHistory: true },
    });
    try {
      await child.turns.prompt("child question");
      const events = child.history.getEvents() as Event[];
      const manifest = events.find((e): e is Extract<Event, { type: "request_input" }> => e.type === "request_input");
      expect(manifest?.transcriptProjection).toBe("full-history-fork-raw");
      expect(manifest?.messagesArtifactRef).toMatch(/^art_/);
      const wireText = JSON.stringify(provider.calls[0]?.messages ?? []);
      expect(wireText).toContain("old question");
      expect(wireText).toContain("parent summary");
      expect(wireText).toContain("new question");
    } finally {
      await child.lifecycle.dispose();
    }
  });
});

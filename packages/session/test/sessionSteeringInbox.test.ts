import { describe, expect, it, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Session } from "../src/session.js";
import { inboxSidecarPath } from "../src/sessionInbox.js";
import type { ChatProvider, StreamEvent } from "@codepilot/contracts/chatProvider.js";

const instantProvider: ChatProvider = {
  name: "mock",
  defaultModel: "mock",
  smallModel: "mock",
  async *stream(): AsyncIterable<StreamEvent> {
    yield { kind: "text_delta", messageId: "m", text: "ok" };
    yield { kind: "done", finishReason: "stop" };
  },
};

describe("session steering inbox durability", () => {
  let dir: string;
  let session: Session;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function makeSession() {
    dir = mkdtempSync(join(tmpdir(), "steer-inbox-"));
    session = new Session(`test_steer_${Date.now()}`, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
      },
      model: "mock-model",
      provider: instantProvider,
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    await session.meta.setTitle("test");
    return session;
  }

  it("persists a steer before accepting it, then consumes it into exactly one linked user event", async () => {
    const s = await makeSession();
    expect(s.turns.steer("correct the approach")).toBe("steered");

    const sidecar = inboxSidecarPath(s.id);
    expect(existsSync(sidecar)).toBe(true);
    const before = JSON.parse(readFileSync(sidecar, "utf8")) as {
      steering?: Array<{ id?: string; text?: string }>;
    };
    const inboxItemId = before.steering?.[0]?.id;
    expect(typeof inboxItemId).toBe("string");

    expect(await s.turns.prompt("go")).toBe("started");
    const linked = s.history.getEvents().filter((e) => e.type === "message" && e.role === "user" && e.inboxItemId === inboxItemId);
    expect(linked).toHaveLength(1);
    expect(linked[0]).toMatchObject({ steer: true });
    expect(existsSync(sidecar)).toBe(false);
  });

  it("persists attachment-carrying steers and consumes them with the same inbox id", async () => {
    const s = await makeSession();
    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(new AbortController());
    expect(
      await s.turns.prompt(
        "inspect these",
        [{ mediaType: "image/png", base64: "aGVsbG8=" }],
        [{ name: "note.txt", mediaType: "text/plain", base64: "aGVsbG8=" }],
        { delivery: "steer" },
      ),
    ).toBe("steered");

    const sidecar = inboxSidecarPath(s.id);
    const before = JSON.parse(readFileSync(sidecar, "utf8")) as {
      steering?: Array<{
        id?: string;
        images?: unknown[];
        savedFiles?: Array<{ name: string }>;
      }>;
    };
    const item = before.steering?.[0];
    expect(typeof item?.id).toBe("string");
    expect(item?.images).toHaveLength(1);
    expect(item?.savedFiles?.[0]?.name).toBe("note.txt");

    (s as unknown as { setCancelController(value: AbortController | null): void }).setCancelController(null);
    expect(await s.turns.prompt("go")).toBe("started");
    const linked = s.history.getEvents().filter((e) => e.type === "message" && e.role === "user" && e.inboxItemId === item?.id);
    expect(linked).toHaveLength(1);
    expect(linked[0]).toMatchObject({ steer: true });
    expect(linked[0]?.type === "message" ? linked[0].images : undefined).toHaveLength(1);
    expect(linked[0]?.type === "message" ? linked[0].files?.[0]?.name : undefined).toBe("note.txt");
    expect(existsSync(sidecar)).toBe(false);
  });
});

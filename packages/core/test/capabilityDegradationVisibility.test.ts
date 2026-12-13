// Capability degradation must be visible: when the wire layer will rewrite
// attached images to placeholders (explicit negative modality evidence), the
// user sees a durable warning at admission — once per input, before the turn.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Session } from "../src/session/session.js";
import { ScriptedChatProvider, textTurn, readPersistedEvents } from "./helpers/sessionTestkit.js";
import type { ImageAttachment } from "../src/types.js";

const image: ImageAttachment = { mediaType: "image/png", base64: "aGVsbG8=", fileName: "x.png" };

let dir: string | undefined;
let session: Session | undefined;

afterEach(async () => {
  await session?.lifecycle.dispose().catch(() => undefined);
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

async function makeSession(capabilities: Record<string, { modalities: string[] }> | undefined) {
  dir = mkdtempSync(join(tmpdir(), "capdeg-"));
  const provider = new ScriptedChatProvider([textTurn("ok")]);
  session = new Session(`test_capdeg_${Date.now()}`, {
    cwd: dir,
    config: {
      provider: "openai",
      model: "mock-model",
      apiKey: "x",
      permissionMode: "yolo",
      sandbox: { mode: "off" },
      autoCompact: false,
      autoMemoryEnabled: false,
      ...(capabilities
        ? { providers: { openai: { modelCapabilities: capabilities } } }
        : {}),
    } as never,
    model: "mock-model",
    provider,
    pluginRuntimes: false,
  });
  await session.lifecycle.init();
  return session;
}

function degradationWarnings(events: unknown[]) {
  return events.filter(
    (e) =>
      (e as { type: string }).type === "error" &&
      String((e as { message?: string }).message).includes("does not advertise image input"),
  );
}

describe("capability degradation visibility", () => {
  it("stays silent even for declared text-only models — the model on the wire is the truth", async () => {
    // The warning gate is gone by design: modality enumeration cannot be
    // complete, so catalogue entries are never negative evidence. Images go
    // to the provider as-is; a genuinely incapable model rejects them itself.
    const s = await makeSession({ "mock-model": { modalities: ["text"] } });
    await s.turns.prompt("look at this", [image]);
    await s.lifecycle.waitUntilIdle();
    const events = readPersistedEvents(s.id);
    expect(degradationWarnings(events).length).toBe(0);
  });

  it("stays silent when the model advertises image input", async () => {
    const s = await makeSession({ "mock-model": { modalities: ["text", "image"] } });
    await s.turns.prompt("look at this", [image]);
    await s.lifecycle.waitUntilIdle();
    expect(degradationWarnings(readPersistedEvents(s.id))).toHaveLength(0);
  });

  it("stays silent for unknown models — pass-through semantics, no false positives", async () => {
    const s = await makeSession(undefined);
    await s.turns.prompt("look at this", [image]);
    await s.lifecycle.waitUntilIdle();
    expect(degradationWarnings(readPersistedEvents(s.id))).toHaveLength(0);
  });

  it("stays silent when no images are attached even for text-only models", async () => {
    const s = await makeSession({ "mock-model": { modalities: ["text"] } });
    await s.turns.prompt("just text");
    await s.lifecycle.waitUntilIdle();
    expect(degradationWarnings(readPersistedEvents(s.id))).toHaveLength(0);
  });
});

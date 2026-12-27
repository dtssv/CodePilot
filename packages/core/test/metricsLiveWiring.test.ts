// Live metrics wiring: events emitted by a running session land on the
// process meter exactly once — the projection hooks the emission funnel, so
// reloading a transcript and subscribing (which replays history to the new
// listener) must NOT re-count already-observed events.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Session } from "@codepilot/session/session.js";
import { SESSIONS_DIR } from "@codepilot/session/sessionUtils.js";
import { Meter, setMeter } from "@codepilot/telemetry/meter.js";
import { ScriptedChatProvider, textTurn } from "./helpers/sessionTestkit.js";
import { randomUUID } from "node:crypto";

const dirs: string[] = [];
const ids: string[] = [];
const sessions: Session[] = [];

afterEach(async () => {
  for (const s of sessions.splice(0)) await s.lifecycle.dispose().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const id of ids.splice(0)) {
    for (const suffix of ["jsonl", "title", "cwd", "state", "history.md", "lock", "inbox.json"]) {
      rmSync(join(SESSIONS_DIR, `${id}.${suffix}`), { force: true });
    }
  }
  setMeter(null);
});

async function makeSession(id: string, cwd: string, provider: ScriptedChatProvider): Promise<Session> {
  const s = new Session(id, {
    cwd,
    config: {
      provider: "openai",
      model: "mock",
      apiKey: "x",
      baseURL: "http://127.0.0.1:9/v1",
      permissionMode: "yolo",
      sandbox: { mode: "off" },
      autoMemoryEnabled: false,
      stopVerify: "off",
    },
    model: "mock",
    provider,
  });
  sessions.push(s);
  await s.lifecycle.init();
  return s;
}

describe("live metrics projection wiring", () => {
  it("counts each emitted event exactly once — reload+subscribe replays add nothing", async () => {
    const meter = new Meter({ enabled: false });
    setMeter(meter);
    const cwd = mkdtempSync(join(tmpdir(), "cp-metrics-"));
    dirs.push(cwd);
    const id = `mx_${randomUUID().slice(0, 8)}`;
    ids.push(id);

    const s = await makeSession(id, cwd, new ScriptedChatProvider([textTurn("answer one")]));
    await s.turns.prompt("hi");
    const after = meter.snapshot().counters["codepilot.turns"] ?? 0;
    expect(after).toBe(1);

    // Reload the same transcript in a fresh session object and subscribe:
    // subscribe replays durable history to the listener — none of it may
    // reach the meter again.
    const s2 = await makeSession(id, cwd, new ScriptedChatProvider([textTurn("unused")]));
    const seen: unknown[] = [];
    s2.subscribe((e) => seen.push(e));
    expect(seen.length).toBeGreaterThan(0); // the replay itself happened
    expect(meter.snapshot().counters["codepilot.turns"] ?? 0).toBe(1);
  }, 30_000);

  it("usage and tool frames land on the meter through real prompt execution", async () => {
    const meter = new Meter({ enabled: false });
    setMeter(meter);
    const cwd = mkdtempSync(join(tmpdir(), "cp-metrics-"));
    dirs.push(cwd);
    const id = `mx_${randomUUID().slice(0, 8)}`;
    ids.push(id);

    const withUsage = [
      { kind: "text_delta" as const, messageId: "m1", text: "plain answer" },
      { kind: "usage" as const, usage: { input: 12, output: 4 } },
      { kind: "done" as const, finishReason: "stop" as const },
    ];
    const s = await makeSession(id, cwd, new ScriptedChatProvider([withUsage]));
    await s.turns.prompt("hi");
    const counters = meter.snapshot().counters;
    expect(counters["codepilot.turns"]).toBe(1);
    const tokenSeries = Object.keys(counters).filter((k) => k.startsWith("codepilot.tokens"));
    expect(tokenSeries.length).toBeGreaterThan(0);
  }, 30_000);
});

// Regression: resuming a session whose persisted provider preset has since
// been deleted from the config must NOT hard-fail the load. The session opens
// with a degraded model resolution; the user re-picks a model. Before the fix,
// rehydrateModelFromPersisted → applyProviderAndModel → useProvider threw
// `Unknown provider preset "opencode"` and the entire resume errored out.

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession } from "../src/session/sessionFactory.js";
import { getSessionsDir } from "@codepilot/session-store/paths.js";
import type { Session } from "../src/session/session.js";

function writeSessionFixture(id: string, cwd: string): void {
  const dir = getSessionsDir();
  mkdirSync(dir, { recursive: true });
  const lines = [
    { type: "format", version: 1 },
    {
      type: "model",
      model: "deepseek-v4.1-flash",
      providerId: "opencode",
      ts: Date.now(),
      nodeId: `n_${id}_1`,
      cwd,
      version: "0.0.0",
      schemaVersion: 1,
    },
    {
      type: "message",
      id: "msg_1",
      role: "user",
      content: [{ type: "text", text: "hello" }],
      ts: Date.now(),
      turnStart: true,
      cwd,
      version: "0.0.0",
    },
    { type: "status", status: "idle", ts: Date.now(), cwd, version: "0.0.0" },
  ];
  writeFileSync(join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

describe("resume with a deleted provider preset", () => {
  let cwd: string;
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    if (cwd) rmSync(cwd, { recursive: true, force: true });
  });

  it("opens the session instead of throwing Unknown provider preset", async () => {
    cwd = mkdtempSync(join(tmpdir(), "cp-resume-missing-"));
    const id = `resume_missing_${Date.now()}`;
    writeSessionFixture(id, cwd);

    // Mirror the truncated-config shape from the 2026-12-10 incident: the
    // opencode preset is gone, only a bare copilot shell remains.
    const config = {
      provider: "openai",
      baseURL: "https://example.invalid/v1",
      apiKey: "sk-fake",
      model: "claude-sonnet-4.5",
      smallModel: "claude-sonnet-4.5",
      permissionMode: "yolo",
      sandbox: { mode: "off" },
      autoCompact: false,
      maxRetries: 0,
      providers: { copilot: { provider: "copilot" } },
    } as never;

    session = await createSession({
      cwd,
      config,
      sessionId: id,
      readOnly: true,
      pluginRuntimes: false,
    } as never);
    expect(session).toBeDefined();
    expect(session.id).toBe(id);
  });
});

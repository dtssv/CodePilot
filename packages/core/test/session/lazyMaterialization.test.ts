import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSession, getSessionsDir } from "../../src/session/session.js";
import type { Event } from "../../src/types.js";

// An unprompted session must leave no on-disk trace: startup noise (model
// selection, untrusted-workspace notices) is held in memory and flushes only
// when the first substantive event materializes the session. Sessions the
// user opens and abandons — every launch of a client creates one — otherwise
// flood the store with format+model shells.
const tempHome = process.env.HOME ?? tmpdir();

function sessionFiles(): string[] {
  try {
    return readdirSync(getSessionsDir()).filter(
      (f) => !f.startsWith("index.db") && !f.endsWith(".lock"),
    );
  } catch {
    return [];
  }
}

describe("lazy session materialization", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "work-"));
  });
  afterEach(() => {
    // Sessions created here are disposed by the test itself.
  });

  it("create + init + setModel without a prompt writes no files", async () => {
    const session = await createSession({ cwd: workDir, config: { skills: { enabled: false } } });
    await session.lifecycle.init();
    await session.models.setModel("deepseek-v4.1-flash").catch(() => undefined);
    await new Promise((r) => setTimeout(r, 200));
    expect(sessionFiles()).toEqual([]);
    await session.lifecycle.dispose().catch(() => undefined);
  });

  it("the first substantive event materializes the file with header → noise → content order", async () => {
    const session = await createSession({ cwd: workDir, config: { skills: { enabled: false } } });
    await session.lifecycle.init();
    await session.models.setModel("deepseek-v4.1-flash").catch(() => undefined);
    const ev = {
      type: "message",
      role: "user",
      content: [{ type: "text", text: "hi" }],
      ts: Date.now(),
    } as Event;
    await (session as unknown as { persistEvent(e: Event): Promise<void> }).persistEvent(ev);
    const jsonl = sessionFiles().find((f) => f.endsWith(".jsonl"));
    expect(jsonl).toBeDefined();
    const types = readFileSync(join(getSessionsDir(), jsonl!), "utf-8")
      .trim()
      .split("\n")
      .map((l) => (JSON.parse(l) as { type: string }).type);
    expect(types).toEqual(["format", "model", "message"]);
    // The workspace sidecar materializes with the file, not before.
    expect(sessionFiles()).toContain(`${jsonl!.replace(/\.jsonl$/, "")}.cwd`);
    await session.lifecycle.dispose().catch(() => undefined);
  });
});

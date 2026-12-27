import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bashTool, bashKillTool, bashOutputTool } from "../src/tools/index.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { isJobCompletionSteerSuppressed, onJobCompletion, recoverableJobCompletions } from "@codepilot/tools/bashJobs.js";
import { createSession } from "../src/session.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

function immediateProvider() {
  return {
    name: "mock",
    defaultModel: "mock",
    smallModel: "mock",
    maxRetries: 0,
    async *stream() {
      yield { kind: "text_delta", messageId: "m", text: "notified" };
      yield { kind: "done", finishReason: "stop" };
    },
  } as never;
}

type EventHost = {
  events: Array<{
    type: string;
    kind?: string;
    text?: string;
    role?: string;
    content?: Array<{ type: string; text?: string }>;
  }>;
};

async function waitForEventText(host: unknown, predicate: (text: string) => boolean): Promise<string> {
  const events = (host as EventHost).events;
  for (let i = 0; i < 200; i++) {
    const hit = events.find((e) => e.type === "system_notice" && e.text && predicate(e.text));
    if (hit?.text) return hit.text;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("expected system_notice was not emitted");
}

async function waitForAssistantText(host: unknown): Promise<string> {
  const events = (host as EventHost).events;
  for (let i = 0; i < 200; i++) {
    const hit = events.find((e) => e.type === "message" && e.role === "assistant");
    const text = hit?.content?.map((block) => block.text ?? "").join("") ?? "";
    if (text) return text;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("completion wake did not produce an assistant response");
}

describe("job completion notifications", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cp-job-steer-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function ctx(): ToolContext {
    return {
      cwd: dir,
      artifact: async () => "art_x",
      readArtifact: async () => "",
      sandbox: resolveSandbox({ mode: "off" }, dir),
    };
  }

  it("bash_kill marks the job so completion steer is suppressed", async () => {
    const ownerCtx = { ...ctx(), sessionId: "owner" };
    const res = await bashTool.execute(
      {
        command: "sh -c 'echo go; sleep 30'",
        run_in_background: true,
      },
      ownerCtx,
    );
    const id = res.content.match(/job_[a-f0-9]{8}/)?.[0];
    expect(id).toBeTruthy();
    expect(isJobCompletionSteerSuppressed(dir, id!)).toBe(false);
    const completed = new Promise<void>((resolve) => {
      const off = onJobCompletion(dir, (meta) => {
        if (meta.id !== id) return;
        off();
        resolve();
      });
    });

    await bashKillTool.execute({ job_id: id! }, ownerCtx);
    expect(isJobCompletionSteerSuppressed(dir, id!)).toBe(true);
    await completed;
    // An explicit kill was already observed by the model/user; reopen recovery
    // must not manufacture a second completion notification for it.
    expect(await recoverableJobCompletions(dir, "owner")).toHaveLength(0);
  }, 15_000);

  it("bash_output of a finished job marks completion steer suppressed", async () => {
    const res = await bashTool.execute({ command: "echo done-now", run_in_background: true }, ctx());
    const id = res.content.match(/job_[a-f0-9]{8}/)?.[0];
    expect(id).toBeTruthy();

    let out = "";
    for (let i = 0; i < 40; i++) {
      out = (await bashOutputTool.execute({ job_id: id! }, ctx())).content;
      if (/\bexited\b|\bfailed\b|\bkilled\b/.test(out)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(out).toMatch(/\bexited\b|\bfailed\b|\bkilled\b/);
    expect(isJobCompletionSteerSuppressed(dir, id!)).toBe(true);
  }, 15_000);

  it("bash_kill on an already exited job returns success with exit code and tail", async () => {
    const res = await bashTool.execute({ command: "echo job-tail-marker", run_in_background: true }, ctx());
    const id = res.content.match(/job_[a-f0-9]{8}/)?.[0];
    expect(id).toBeTruthy();

    for (let i = 0; i < 40; i++) {
      const out = (await bashOutputTool.execute({ job_id: id! }, ctx())).content;
      if (/\bexited\b|\bfailed\b|\bkilled\b/.test(out)) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const killRes = await bashKillTool.execute({ job_id: id! }, ctx());
    expect(killRes.isError).toBeFalsy();
    expect(killRes.content).toContain("already exited");
    expect(killRes.content).toContain("exit code 0");
    expect(killRes.content).toContain("job-tail-marker");
  }, 15_000);

  it("recovers a terminal background-job completion after the owning session was disposed", async () => {
    const first = await createSession({
      cwd: dir,
      provider: immediateProvider(),
    });
    const res = await bashTool.execute(
      {
        command: "sh -c 'echo recovered-tail; sleep 1'",
        run_in_background: true,
      },
      { ...ctx(), sessionId: first.id },
    );
    const id = res.content.match(/job_[a-f0-9]{8}/)?.[0];
    expect(id).toBeTruthy();
    const completed = new Promise<void>((resolve) => {
      const off = onJobCompletion(dir, () => {
        off();
        resolve();
      });
    });
    await completed;
    await first.lifecycle.dispose();

    const second = await createSession({
      cwd: dir,
      sessionId: first.id,
      provider: immediateProvider(),
    });
    try {
      const text = await waitForEventText(second, (t) => t.includes(`id="${id}"`));
      expect(text).toContain('<background-result kind="shell"');
      expect(text).toContain("recovered-tail");
      expect(await waitForAssistantText(second)).toContain("notified");
      expect((second as unknown as EventHost).events.some((e) => e.type === "message" && e.role === "user")).toBe(false);
    } finally {
      await second.lifecycle.dispose().catch(() => undefined);
    }
  }, 15_000);

  it("does not deliver a background-job completion to a different session in the same cwd", async () => {
    const owner = await createSession({
      cwd: dir,
      provider: immediateProvider(),
    });
    const other = await createSession({
      cwd: dir,
      provider: immediateProvider(),
    });
    try {
      const res = await bashTool.execute(
        {
          command: "sh -c 'echo owner-only-tail; sleep 0.2'",
          run_in_background: true,
        },
        { ...ctx(), sessionId: owner.id },
      );
      const id = res.content.match(/job_[a-f0-9]{8}/)?.[0];
      expect(id).toBeTruthy();
      const text = await waitForEventText(owner, (t) => t.includes(`id="${id}"`));
      expect(text).toContain("owner-only-tail");
      await new Promise((r) => setTimeout(r, 250));
      const foreign = (other as unknown as EventHost).events.filter((e) => e.type === "system_notice" && e.text?.includes(`id="${id}"`));
      expect(foreign).toEqual([]);
      expect((other as unknown as EventHost).events.some((e) => e.type === "message" && e.role === "assistant")).toBe(false);
    } finally {
      await owner.lifecycle.dispose().catch(() => undefined);
      await other.lifecycle.dispose().catch(() => undefined);
    }
  }, 15_000);
});

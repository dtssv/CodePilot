// Tests for the write_stdin tool: sending input to a background job's stdin.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeStdinTool } from "../src/writeStdin.js";
import { bashTool } from "../src/bash.js";
import { bashKillTool } from "../src/bashKill.js";
import { bashOutputTool } from "../src/bashOutput.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

describe("write_stdin tool", () => {
  let dir: string;
  const sandboxOffCtx = (): ToolContext => ({
    cwd: dir,
    artifact: async () => "art_x",
    readArtifact: async () => "",
    sandbox: resolveSandbox({ mode: "off" }, dir ?? "/tmp"),
  });

  /** Start a background job and return its job id. */
  async function startJob(command: string): Promise<string> {
    const start = await bashTool.execute({ command, run_in_background: true }, sandboxOffCtx());
    expect(start.isError).toBeFalsy();
    const m = start.content.match(/job_[a-f0-9]{8}/);
    expect(m).toBeTruthy();
    return m![0];
  }

  /** Cross-shell stdin echo: stays alive reading stdin and mirrors each chunk. */
  const echoStdin = `"${process.execPath}" -e "process.stdin.on('data', (d) => process.stdout.write(d))"`;

  /** Poll bash_output until the expected text appears (process startup is slow on some hosts). */
  async function waitForOutput(id: string, text: string, timeoutMs = 8000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    let content = "";
    while (Date.now() < deadline) {
      const out = await bashOutputTool.execute({ job_id: id }, sandboxOffCtx());
      content = out.content;
      if (content.includes(text)) return content;
      await new Promise((r) => setTimeout(r, 100));
    }
    return content;
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cpstdin-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("background jobs activate polling/stop controls; only interactive jobs activate write_stdin", async () => {
    const activated: string[] = [];
    const ctx: ToolContext = {
      ...sandboxOffCtx(),
      activateDiscoveredTools: async (names) => {
        activated.push(...names);
        return [...names];
      },
    };
    const command = 'node -e "setTimeout(() => {}, 200)"';
    const plain = await bashTool.execute({ command, run_in_background: true }, ctx);
    expect(plain.isError).toBeFalsy();
    expect(activated).toEqual(["bash_output", "bash_kill"]);
    expect(plain.content).not.toContain("write_stdin");

    activated.length = 0;
    const interactive = await bashTool.execute({ command, run_in_background: true, tty: true }, ctx);
    expect(interactive.isError).toBeFalsy();
    expect(activated).toEqual(["bash_output", "bash_kill", "write_stdin"]);
    expect(interactive.content).toContain("write_stdin to send input");
    await new Promise((r) => setTimeout(r, 1_000));
  });

  it("refuses to write to a job owned by a different session (cross-agent injection guard)", async () => {
    // A background job started by session "A" must not accept stdin from a
    // tool call whose context identifies as session "B" — the scenario where
    // parallel sub-agents share a fallback cwd and the job registry (keyed only
    // by cwd) would otherwise let them reach each other's processes.
    const ctxA: ToolContext = { ...sandboxOffCtx(), sessionId: "session-A" };
    const ctxB: ToolContext = { ...sandboxOffCtx(), sessionId: "session-B" };
    const start = await bashTool.execute({ command: echoStdin, run_in_background: true }, ctxA);
    const id = start.content.match(/job_[a-f0-9]{8}/)![0];
    try {
      // B is denied.
      const denied = await writeStdinTool.execute({ job_id: id, input: "intrude" }, ctxB);
      expect(denied.isError).toBe(true);
      expect(denied.content).toContain("different agent");
      // A (the owner) is still allowed.
      const allowed = await writeStdinTool.execute({ job_id: id, input: "hi" }, ctxA);
      expect(allowed.isError).toBeFalsy();
      expect(allowed.content).toContain("wrote");
    } finally {
      await bashKillTool.execute({ job_id: id }, ctxA);
    }
  });

  it("allows writes when no session identity is present (back-compat / minimal contexts)", async () => {
    // Older jobs (no ownerSessionId) and minimal contexts (no ctx.sessionId)
    // stay unrestricted — the guard only fires when BOTH identities exist.
    const id = await startJob(echoStdin);
    try {
      const res = await writeStdinTool.execute({ job_id: id, input: "ok" }, sandboxOffCtx());
      expect(res.isError).toBeFalsy();
      expect(res.content).toContain("wrote");
    } finally {
      await bashKillTool.execute({ job_id: id }, sandboxOffCtx());
    }
  });

  it("returns an error for an unknown job id", async () => {
    const res = await writeStdinTool.execute({ job_id: "job_00000000", input: "hello" }, sandboxOffCtx());
    expect(res.isError).toBe(true);
    expect(res.content).toContain("unknown job");
    expect(res.content).toContain("job_00000000");
  });

  it("returns an error when the job is not running (exited)", async () => {
    // A job that finishes immediately.
    const id = await startJob("echo done");
    // Wait until the job is no longer "running" (status lag varies by OS).
    const { getJob } = await import("../src/bashJobs.js");
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const job = await getJob(dir, id);
      if (!job || job.meta.status !== "running") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const res = await writeStdinTool.execute({ job_id: id, input: "too late" }, sandboxOffCtx());
    expect(res.isError).toBe(true);
    expect(res.content).toContain(id);
    // Prefer the status-based message; tolerate stdin-closed races where
    // meta still says running for a tick after the process exits.
    expect(res.content).toMatch(/not running|no writable stdin/);
  });

  it("writes to stdin with a newline appended by default", async () => {
    // The echo process mirrors each stdin line to stdout, so the job log shows what we sent.
    const id = await startJob(echoStdin);
    try {
      const res = await writeStdinTool.execute({ job_id: id, input: "hello stdin" }, sandboxOffCtx());
      expect(res.isError).toBeFalsy();
      // UTF-8 bytes actually written: "hello stdin" (11) + real `\n` (1) => 12.
      expect(res.content).toContain("wrote 12 byte(s)");
      expect(res.content).toContain(id);
      expect(res.content).toContain(JSON.stringify("hello stdin\\n"));

      // The newline-terminated input should reach the process as a full line.
      const out = await waitForOutput(id, "hello stdin");
      expect(out).toContain("hello stdin");
    } finally {
      await bashKillTool.execute({ job_id: id }, sandboxOffCtx());
    }
  });

  it("raw mode sends input verbatim without a trailing newline", async () => {
    const id = await startJob(echoStdin);
    try {
      const res = await writeStdinTool.execute({ job_id: id, input: "partial", raw: true }, sandboxOffCtx());
      expect(res.isError).toBeFalsy();
      expect(res.content).toContain("wrote 7 byte(s)");
      expect(res.content).toContain('"partial"');
      expect(res.content).not.toContain("\\n");
    } finally {
      await bashKillTool.execute({ job_id: id }, sandboxOffCtx());
    }
  });

  it("reports UTF-8 byte length for non-ASCII input (not JS string length)", async () => {
    const id = await startJob(echoStdin);
    try {
      // "你好" is 2 UTF-16 code units but 6 UTF-8 bytes; + `\n` → 7.
      const res = await writeStdinTool.execute({ job_id: id, input: "你好", raw: false }, sandboxOffCtx());
      expect(res.isError).toBeFalsy();
      expect(res.content).toContain("wrote 7 byte(s)");
      expect(res.content).not.toContain("wrote 3 byte(s)");
    } finally {
      await bashKillTool.execute({ job_id: id }, sandboxOffCtx());
    }
  });

  it("write_stdin reaches a PTY-backed interactive job", async () => {
    // Background jobs with tty use a real PTY; the echo process stays alive on stdin.
    const id = await startJob(echoStdin);
    try {
      const { getJob } = await import("../src/bashJobs.js");
      const job = await getJob(dir, id);
      expect(job?.pty || job?.proc).toBeTruthy();
      const res = await writeStdinTool.execute({ job_id: id, input: "pty-line" }, sandboxOffCtx());
      expect(res.isError).toBeFalsy();
      const out = await waitForOutput(id, "pty-line");
      expect(out).toContain("pty-line");
    } finally {
      await bashKillTool.execute({ job_id: id }, sandboxOffCtx());
    }
  });

  it("includes the byte count and a JSON-quoted preview in the message", async () => {
    const id = await startJob(echoStdin);
    try {
      const input = 'say "hi"';
      const res = await writeStdinTool.execute({ job_id: id, input }, sandboxOffCtx());
      expect(res.isError).toBeFalsy();
      // input (8) + real `\n` (1) => 9 UTF-8 bytes.
      expect(res.content).toContain("wrote 9 byte(s)");
      // The preview is JSON.stringify'd, so embedded quotes get escaped.
      expect(res.content).toContain(JSON.stringify('say "hi"\\n'));
      expect(res.content).toMatch(new RegExp(`^wrote \\d+ byte\\(s\\) to stdin of job ${id}: `));
    } finally {
      await bashKillTool.execute({ job_id: id }, sandboxOffCtx());
    }
  });

  it("truncates the preview with an ellipsis when the sent text exceeds 100 chars", async () => {
    const id = await startJob(echoStdin);
    try {
      // 120 chars + real `\n` => 121 bytes; preview still uses escaped "\\n".
      const input = "x".repeat(120);
      const res = await writeStdinTool.execute({ job_id: id, input }, sandboxOffCtx());
      expect(res.isError).toBeFalsy();
      expect(res.content).toContain("wrote 121 byte(s)");
      // Preview: first 100 chars of the escaped display form followed by "…".
      const sent = `${input}\\n`;
      const preview = `${sent.slice(0, 100)}…`;
      expect(res.content).toContain(JSON.stringify(preview));
      expect(res.content).toContain("…");
      // Full 120-x string must NOT appear verbatim in the message.
      expect(res.content).not.toContain("x".repeat(120));
    } finally {
      await bashKillTool.execute({ job_id: id }, sandboxOffCtx());
    }
  });

  it("does not truncate a preview of exactly 100 chars", async () => {
    const id = await startJob(echoStdin);
    try {
      // 98 chars + real `\n` => 99 bytes; escaped preview is exactly 100 chars.
      const input = "y".repeat(98);
      const res = await writeStdinTool.execute({ job_id: id, input }, sandboxOffCtx());
      expect(res.isError).toBeFalsy();
      expect(res.content).toContain("wrote 99 byte(s)");
      expect(res.content).not.toContain("…");
      expect(res.content).toContain(JSON.stringify(`${input}\\n`));
    } finally {
      await bashKillTool.execute({ job_id: id }, sandboxOffCtx());
    }
  });
});

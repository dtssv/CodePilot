// Kill matrix: real-process SIGKILL crash recovery. The child harness
// (helpers/crashChild.mjs) runs a scripted scenario against source core
// and kills itself at a precise execution point. The parent then reloads the
// session in-process — the dead pid makes the writer lease reclaimable, which
// is exactly what a crash looks like in production — and asserts the durable
// invariants: input never lost nor duplicated, started side effects sealed as
// outcome-unknown (never blindly re-run), and the transcript resumable.

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";

import { Session } from "@codepilot/session/session.js";
import { sessionPath, SESSIONS_DIR } from "@codepilot/session/sessionUtils.js";
import type { Event } from "../src/types.js";
import { ScriptedChatProvider, textTurn, unansweredToolUseIds } from "./helpers/sessionTestkit.js";
import { formatViolations, transcriptViolations, unansweredAfterReconcile } from "./helpers/transcriptInvariants.js";
import { rmTree } from "./helpers/rmTree.js";
import { projectStatePath } from "@codepilot/platform/projectState.js";
import { createServer, type Server } from "node:http";

const CHILD = join(__dirname, "helpers", "crashChild.mjs");
const require = createRequire(import.meta.url);
const TSX_CLI = join(dirname(require.resolve("tsx/package.json")), "dist", "cli.mjs");

interface CrashOutcome {
  signal: string | null;
  code: number | null;
  stdout: string;
  stderr: string;
}

function runChild(cfg: { sessionId: string; cwd: string; scenario: string; blackholePort?: number; killAfterMs?: number }): Promise<CrashOutcome> {
  return new Promise((resolve) => {
    execFile(process.execPath, [TSX_CLI, "--conditions=source", CHILD, JSON.stringify(cfg)], { timeout: 25_000 }, (err, stdout, stderr) => {
      // execFile reports a killed child via err.code === null + signal, or
      // err.code === 137 depending on the shell path; capture both shapes.
      const anyErr = err as (NodeJS.ErrnoException & { signal?: string | null }) | null;
      resolve({
        signal: (anyErr?.signal as string | null) ?? null,
        code: typeof anyErr?.code === "number" ? anyErr.code : null,
        stdout: String(stdout),
        stderr: String(stderr),
      });
    });
  });
}

function persisted(id: string): Event[] {
  return readFileSync(sessionPath(id), "utf-8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Event);
}

function userMessages(events: readonly Event[]): Event[] {
  return events.filter((e) => e.type === "message" && e.role === "user");
}

describe("kill matrix — real-process crash recovery", () => {
  const dirs: string[] = [];
  const ids: string[] = [];
  const sessions: Session[] = [];

  afterEach(async () => {
    for (const s of sessions.splice(0)) await s.lifecycle.dispose().catch(() => undefined);
    for (const d of dirs.splice(0)) rmTree(d);
    for (const id of ids.splice(0)) {
      for (const suffix of ["jsonl", "title", "cwd", "state", "history.md", "lock", "inbox.json"]) {
        const path = join(SESSIONS_DIR, `${id}.${suffix}`);
        if (existsSync(path)) rmSync(path, { force: true });
      }
    }
  });

  async function crash(
    scenario: string,
    extra?: { blackholePort?: number; killAfterMs?: number },
  ): Promise<{ id: string; cwd: string; outcome: CrashOutcome }> {
    const cwd = mkdtempSync(join(tmpdir(), `killmatrix-${scenario}-`));
    dirs.push(cwd);
    const id = `km_${scenario.replace(/-/g, "_")}_${randomUUID().slice(0, 8)}`;
    ids.push(id);
    const outcome = await runChild({ sessionId: id, cwd, scenario, ...extra });
    expect(outcome.stderr).not.toContain("TRIPWIRE_TIMEOUT");
    expect(outcome.stderr).not.toContain("unknown scenario");
    expect(outcome.stdout).toContain("READY");
    // SIGKILL is the expected death for every scenario. Windows
    // TerminateProcess reports exit code 1 with no signal.
    const killedForcefully =
      outcome.signal === "SIGKILL" || outcome.code === 137 || outcome.code === null || (process.platform === "win32" && outcome.code === 1);
    expect(killedForcefully).toBe(true);
    // The raw pre-recovery log must already satisfy the structural invariants:
    // chain integrity, unique inputs, write-ahead ordering. Recovery logic is
    // only meaningful if the log it reads was never corrupt.
    expect(formatViolations(transcriptViolations(persisted(id)))).toBe("");
    return { id, cwd, outcome };
  }

  async function reopen(id: string, cwd: string, continuation?: ScriptedChatProvider): Promise<Session> {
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
      provider: continuation ?? new ScriptedChatProvider([textTurn("continued")]),
      pluginRuntimes: false,
    });
    sessions.push(s);
    await s.lifecycle.init();
    // Post-reconciliation invariants are uniform across every crash point:
    // structurally clean log and zero unanswered tool uses.
    const recovered = persisted(id);
    expect(formatViolations(transcriptViolations(recovered))).toBe("");
    expect(unansweredAfterReconcile(recovered)).toEqual([]);
    return s;
  }

  async function waitUntilIdle(s: Session): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < 8_000) {
      if (!s.turns.isBusy()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("session stayed busy");
  }

  async function waitForNoticeReceipt(id: string, s: Session, continuation: ScriptedChatProvider): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < 8_000) {
      const receipted = persisted(id).some((e) => e.type === "request" && e.ok === true && (e.systemNoticeIds ?? []).includes("bg_4_sub_notice"));
      if (receipted) return;
      if (!s.turns.isBusy() && continuation.calls.length === 0) {
        await s.turns.prompt("continue");
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("notice was not receipted after reload");
  }

  it("mid-first-stream: input durable exactly once, partial stream leaves no phantom output, run resumable", async () => {
    const { id, cwd } = await crash("mid-first-stream");
    const raw = persisted(id);
    expect(userMessages(raw)).toHaveLength(1);
    // Crash during sampling: the claim is in the log, no assistant output is durable.
    expect(raw.some((e) => e.type === "status" && e.status === "running")).toBe(true);
    expect(raw.filter((e) => e.type === "message" && e.role === "assistant")).toHaveLength(0);

    const continuation = new ScriptedChatProvider([textTurn("after crash")]);
    const s = await reopen(id, cwd, continuation);
    const recovered = persisted(id);
    // Reload reconciled the dead running claim to idle exactly once.
    expect(recovered.some((e) => e.type === "status" && e.status === "idle")).toBe(true);
    expect(userMessages(recovered)).toHaveLength(1);

    await s.turns.prompt("please continue");
    const wire = JSON.stringify(continuation.calls[0]?.messages ?? []);
    // Exactly one durable copy of the original input reaches the provider — no
    // duplicated admission from the crashed inbox item.
    expect(wire.match(/do the work/g) ?? []).toHaveLength(1);
    expect(wire).toContain("please continue");
  }, 40_000);

  it("before-first-byte: crash after admission+claim before sampling produces no phantom work", async () => {
    const { id, cwd } = await crash("before-first-byte");
    const raw = persisted(id);
    expect(userMessages(raw)).toHaveLength(1);
    expect(raw.filter((e) => e.type === "message" && e.role === "assistant")).toHaveLength(0);
    expect(raw.filter((e) => e.type === "tool_call")).toHaveLength(0);

    const continuation = new ScriptedChatProvider([textTurn("recovered")]);
    const s = await reopen(id, cwd, continuation);
    await s.turns.prompt("go again");
    expect(persisted(id).some((e) => e.type === "status" && e.status === "idle")).toBe(true);
    const wire = JSON.stringify(continuation.calls[0]?.messages ?? []);
    expect(wire.match(/do the work/g) ?? []).toHaveLength(1);
  }, 40_000);

  it("mid-second-stream: a completed tool round survives intact while the crashed turn is reconciled", async () => {
    const { id, cwd } = await crash("mid-second-stream");
    // The write_file round completed before the crash: real side effect.
    expect(readFileSync(join(cwd, "note.txt"), "utf-8")).toBe("hello crash\n");
    const raw = persisted(id);
    expect(raw.some((e) => e.type === "tool_result" && e.toolCallId === "call_write")).toBe(true);

    await reopen(id, cwd);
    const recovered = persisted(id);
    // After reconciliation every tool_use in the transcript has an answer.
    expect(unansweredToolUseIds(recovered)).toEqual([]);
    // The completed round must NOT be retroactively marked unknown.
    const completed = recovered.find((e) => e.type === "tool_result" && e.toolCallId === "call_write");
    expect(completed && completed.type === "tool_result" ? completed.error?.code : "missing").not.toBe("outcome_unknown");
  }, 40_000);

  it("mid-bash-side-effect: started mutating tool seals outcome_unknown and is never blindly re-run", async () => {
    const { id, cwd } = await crash("mid-bash-side-effect");
    // The side effect landed exactly once before the kill.
    const counter = readFileSync(join(cwd, "counter.txt"), "utf-8");
    expect(counter.trim().split("\n")).toEqual(["ran"]);
    const raw = persisted(id);
    // Write-ahead evidence: the start is durable, the result is not.
    expect(raw.some((e) => e.type === "tool_started" && e.toolCallId === "call_bash")).toBe(true);
    expect(raw.some((e) => e.type === "tool_result" && e.toolCallId === "call_bash")).toBe(false);

    const continuation = new ScriptedChatProvider([textTurn("verifying state")]);
    const s = await reopen(id, cwd, continuation);
    const recovered = persisted(id);
    // Reconciliation sealed the unanswered started call as outcome-unknown.
    const seal = recovered.find((e) => e.type === "tool_result" && e.toolCallId === "call_bash");
    expect(seal).toBeTruthy();
    expect(seal && seal.type === "tool_result" ? seal.error?.code : undefined).toBe("outcome_unknown");
    expect(unansweredToolUseIds(recovered)).toEqual([]);

    // Continuation: the model sees the outcome-unknown evidence, and the
    // counter proves nothing re-ran the side effect in the meantime.
    await s.turns.prompt("continue");
    expect(readFileSync(join(cwd, "counter.txt"), "utf-8").trim().split("\n")).toEqual(["ran"]);
    const wire = JSON.stringify(continuation.calls[0]?.messages ?? []);
    expect(wire).toContain("outcome");
    expect(wire).toContain("verify");
  }, 40_000);

  it("mid-foreground-subagent: parent dies with a member in flight; transcript survives, invocation seals unknown", async () => {
    // Blackhole HTTP server: accepts and never responds, so the sub-agent's
    // config-built provider hangs inside its first request — deterministically
    // still running when the timed SIGKILL lands.
    const blackhole: Server = createServer((req) => {
      req.resume();
    });
    await new Promise<void>((done) => blackhole.listen(0, "127.0.0.1", () => done()));
    const { port } = blackhole.address() as { port: number };
    try {
      const { id, cwd } = await crash("mid-foreground-subagent", {
        blackholePort: port,
        killAfterMs: 2500,
      });
      // The sub-agent's own write-ahead transcript survived the parent's death:
      // input admission is durable even though the member never produced output.
      const subDir = projectStatePath(cwd, "subagents");
      const { readdirSync } = await import("node:fs");
      const transcripts = existsSync(subDir) ? readdirSync(subDir).filter((f) => f.endsWith(".jsonl")) : [];
      expect(transcripts.length).toBe(1);
      const subEvents = readFileSync(join(subDir, transcripts[0]!), "utf-8")
        .split("\n")
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l) as Event);
      expect(subEvents.some((e) => e.type === "message" && e.role === "user" && JSON.stringify(e.content).includes("inspect the repo forever"))).toBe(true);

      // Parent side: the task invocation started (write-ahead) with no terminal.
      const raw = persisted(id);
      expect(raw.some((e) => e.type === "tool_started" && e.toolCallId === "call_task")).toBe(true);
      expect(raw.some((e) => e.type === "tool_result" && e.toolCallId === "call_task")).toBe(false);

      await reopen(id, cwd);
      const recovered = persisted(id);
      const seal = recovered.find((e) => e.type === "tool_result" && e.toolCallId === "call_task");
      expect(seal && seal.type === "tool_result" ? seal.error?.code : undefined).toBe("outcome_unknown");
    } finally {
      blackhole.close();
    }
  }, 40_000);

  it("mid-background-subagent: a detached job in flight at parent death is sealed interrupted on reload", async () => {
    const blackhole: Server = createServer((req) => {
      req.resume();
    });
    await new Promise<void>((done) => blackhole.listen(0, "127.0.0.1", () => done()));
    const { port } = blackhole.address() as { port: number };
    try {
      const { id, cwd } = await crash("mid-background-subagent", {
        blackholePort: port,
        killAfterMs: 5000,
      });
      // The dispatch lifecycle row is durable write-ahead: running, with the
      // member session correlation.
      const raw = persisted(id);
      const running = raw.find((e) => e.type === "subagent" && e.background === true && e.state === "running");
      expect(running).toBeTruthy();
      const memberSession = running && running.type === "subagent" ? running.sessionId : undefined;
      expect(memberSession).toMatch(/^sub_/);
      // The member's own write-ahead transcript exists with its input admitted.
      const subDir = projectStatePath(cwd, "subagents");
      const { readdirSync } = await import("node:fs");
      const transcripts = existsSync(subDir) ? readdirSync(subDir).filter((f) => f.endsWith(".jsonl")) : [];
      expect(transcripts.length).toBe(1);
      expect(readFileSync(join(subDir, transcripts[0]!), "utf-8")).toContain("watch the repo forever");

      // Reload: the dead process cannot still be running the job, so the
      // projection must seal it interrupted exactly once — not leave a
      // forever-running row, and not fabricate a completion.
      const s = await reopen(id, cwd);
      const jobs = await s.subagents.listBackgroundSubagents();
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({
        sessionId: memberSession,
        status: "interrupted",
        live: false,
      });
      const terminalRows = persisted(id).filter((e) => e.type === "subagent" && e.sessionId === memberSession && e.state === "interrupted");
      expect(terminalRows).toHaveLength(1);
      expect(persisted(id).some((e) => e.type === "system_notice" && e.kind === "background_subagent_completion")).toBe(false);
    } finally {
      blackhole.close();
    }
  }, 40_000);

  it("notice-complete: a persisted completion notice survives crash before delivery", async () => {
    const { id, cwd } = await crash("notice-complete");
    const raw = persisted(id);
    expect(raw.filter((e) => e.type === "system_notice" && e.id === "bg_4_sub_notice")).toHaveLength(1);
    expect(raw.some((e) => e.type === "request" && e.ok === true && (e.systemNoticeIds ?? []).includes("bg_4_sub_notice"))).toBe(false);

    const continuation = new ScriptedChatProvider([textTurn("saw the notice"), textTurn("after notice")]);
    const s = await reopen(id, cwd, continuation);
    await waitForNoticeReceipt(id, s, continuation);
    const wire = JSON.stringify(continuation.calls.flatMap((call) => call.messages));
    expect(wire.match(/crash-matrix result/g) ?? []).toHaveLength(1);
    const receipts = persisted(id).filter((e) => e.type === "request" && e.ok === true);
    expect(receipts.at(-1)?.systemNoticeIds).toContain("bg_4_sub_notice");
    await s.turns.prompt("after notice");
    await waitUntilIdle(s);
    const after = JSON.stringify(continuation.calls.flatMap((call) => call.messages));
    expect(after.match(/crash-matrix result/g) ?? []).toHaveLength(1);
  }, 40_000);

  it("notice-deliver: crash during delivery redelivers the same notice exactly once after reload", async () => {
    const { id, cwd } = await crash("notice-deliver");
    const raw = persisted(id);
    expect(raw.filter((e) => e.type === "system_notice" && e.id === "bg_4_sub_notice")).toHaveLength(1);
    const noticeIdx = raw.findIndex((e) => e.type === "system_notice" && e.id === "bg_4_sub_notice");
    expect(raw.slice(noticeIdx + 1).some((e) => e.type === "status" && e.status === "running")).toBe(true);
    expect(raw.some((e) => e.type === "request" && e.ok === true && (e.systemNoticeIds ?? []).includes("bg_4_sub_notice"))).toBe(false);

    const continuation = new ScriptedChatProvider([textTurn("redelivered"), textTurn("after redelivery")]);
    const s = await reopen(id, cwd, continuation);
    await waitForNoticeReceipt(id, s, continuation);
    const wire = JSON.stringify(continuation.calls.flatMap((call) => call.messages));
    expect(wire.match(/crash-matrix result/g) ?? []).toHaveLength(1);
    expect(persisted(id).filter((e) => e.type === "system_notice" && e.id === "bg_4_sub_notice")).toHaveLength(1);
    const receipts = persisted(id).filter((e) => e.type === "request" && e.ok === true);
    expect(receipts.at(-1)?.systemNoticeIds).toContain("bg_4_sub_notice");
    await s.turns.prompt("after redelivery");
    await waitUntilIdle(s);
    const after = JSON.stringify(continuation.calls.flatMap((call) => call.messages));
    expect(after.match(/crash-matrix result/g) ?? []).toHaveLength(1);
  }, 40_000);

  it("notice-ack: crash after the delivery receipt does not redeliver", async () => {
    const { id, cwd } = await crash("notice-ack");
    const raw = persisted(id);
    expect(raw.some((e) => e.type === "request" && e.ok === true && (e.systemNoticeIds ?? []).includes("bg_4_sub_notice"))).toBe(true);

    const continuation = new ScriptedChatProvider([textTurn("after ack")]);
    const s = await reopen(id, cwd, continuation);
    await waitUntilIdle(s);
    await s.turns.prompt("next turn");
    await waitUntilIdle(s);
    const wire = JSON.stringify(continuation.calls.flatMap((call) => call.messages));
    expect(wire).not.toContain("crash-matrix result");
  }, 40_000);

  it("before-tool-started: durable call without the write-ahead marker seals interrupted, never outcome-unknown", async () => {
    const { id, cwd } = await crash("before-tool-started", {
      killAfterMs: 1200,
    });
    const raw = persisted(id);
    expect(raw.some((e) => e.type === "tool_call" && e.id === "call_chaos")).toBe(true);
    expect(raw.some((e) => e.type === "tool_started" && e.toolCallId === "call_chaos")).toBe(false);
    expect(raw.some((e) => e.type === "tool_result" && e.toolCallId === "call_chaos")).toBe(false);
    expect(existsSync(join(cwd, "chaos-counter.txt"))).toBe(false);

    await reopen(id, cwd);
    const recovered = persisted(id);
    const seal = recovered.find((e) => e.type === "tool_result" && e.toolCallId === "call_chaos");
    expect(seal).toBeTruthy();
    expect(seal && seal.type === "tool_result" ? seal.error : undefined).toEqual({
      code: "interrupted",
      retryable: true,
      origin: "runtime",
    });
    expect(seal && seal.type === "tool_result" ? seal.error?.code : undefined).not.toBe("outcome_unknown");
    expect(existsSync(join(cwd, "chaos-counter.txt"))).toBe(false);
  }, 40_000);

  it("after-tool-started: marker without a completed body seals outcome_unknown and does not invent a side effect", async () => {
    const { id, cwd } = await crash("after-tool-started");
    const raw = persisted(id);
    expect(raw.some((e) => e.type === "tool_started" && e.toolCallId === "call_chaos")).toBe(true);
    expect(raw.some((e) => e.type === "tool_result" && e.toolCallId === "call_chaos")).toBe(false);
    // The controlled body died before its mutation; recovery still must not
    // call that a success or a safe never-started call — the marker means the
    // body may have run.
    expect(existsSync(join(cwd, "chaos-counter.txt"))).toBe(false);

    await reopen(id, cwd);
    const recovered = persisted(id);
    const seal = recovered.find((e) => e.type === "tool_result" && e.toolCallId === "call_chaos");
    expect(seal && seal.type === "tool_result" ? seal.error?.code : undefined).toBe("outcome_unknown");
    expect(seal && seal.type === "tool_result" ? seal.isError : undefined).toBe(true);
    expect(unansweredToolUseIds(recovered)).toEqual([]);
  }, 40_000);

  it("after-tool-body-before-result: the mutation lands once and the missing result remains outcome_unknown", async () => {
    const { id, cwd } = await crash("after-tool-body-before-result");
    expect(readFileSync(join(cwd, "chaos-counter.txt"), "utf-8").trim().split("\n")).toEqual(["ran"]);
    const raw = persisted(id);
    expect(raw.some((e) => e.type === "tool_started" && e.toolCallId === "call_chaos")).toBe(true);
    expect(raw.some((e) => e.type === "tool_result" && e.toolCallId === "call_chaos")).toBe(false);

    const continuation = new ScriptedChatProvider([textTurn("verify before retry")]);
    const s = await reopen(id, cwd, continuation);
    const recovered = persisted(id);
    const seal = recovered.find((e) => e.type === "tool_result" && e.toolCallId === "call_chaos");
    expect(seal && seal.type === "tool_result" ? seal.error?.code : undefined).toBe("outcome_unknown");
    expect(seal && seal.type === "tool_result" ? seal.isError : undefined).toBe(true);

    await s.turns.prompt("continue");
    expect(readFileSync(join(cwd, "chaos-counter.txt"), "utf-8").trim().split("\n")).toEqual(["ran"]);
    expect(JSON.stringify(continuation.calls[0]?.messages ?? [])).toContain("UNKNOWN");
  }, 40_000);

  it("nested-code-mode-body: crash inside a nested invocation seals both outer and nested outcomes without replay", async () => {
    const { id, cwd } = await crash("nested-code-mode-body");
    expect(readFileSync(join(cwd, "chaos-counter.txt"), "utf-8").trim().split("\n")).toEqual(["ran"]);
    const raw = persisted(id);
    expect(raw.some((e) => e.type === "tool_started" && e.toolCallId === "call_code")).toBe(true);
    expect(raw.some((e) => e.type === "tool_result" && e.toolCallId === "call_code")).toBe(false);
    const nestedStarted = raw.filter(
      (e) => e.type === "tool_invocation" && e.parentToolCallId === "call_code" && e.name === "chaos_write" && e.phase === "started",
    );
    expect(nestedStarted).toHaveLength(1);
    expect(raw.some((e) => e.type === "tool_invocation" && e.parentToolCallId === "call_code" && e.name === "chaos_write" && e.phase === "finished")).toBe(
      false,
    );

    const s = await reopen(id, cwd);
    const recovered = persisted(id);
    const outer = recovered.find((e) => e.type === "tool_result" && e.toolCallId === "call_code");
    expect(outer && outer.type === "tool_result" ? outer.error?.code : undefined).toBe("outcome_unknown");
    const nestedFinished = recovered.filter(
      (e) => e.type === "tool_invocation" && e.parentToolCallId === "call_code" && e.name === "chaos_write" && e.phase === "finished",
    );
    expect(nestedFinished).toHaveLength(1);
    expect(nestedFinished[0]).toMatchObject({
      ok: false,
      error: { code: "outcome_unknown", retryable: false, origin: "runtime" },
    });
    const ledger = s.introspection.getToolInvocationLedger();
    expect(ledger.find((row) => row.parentToolCallId === "call_code" && row.name === "chaos_write")?.outcome).toBe("unknown_outcome");
    expect(readFileSync(join(cwd, "chaos-counter.txt"), "utf-8").trim().split("\n")).toEqual(["ran"]);
  }, 40_000);

  it("cross-process lease: the dead writer's lock never blocks reload", async () => {
    const { id, cwd } = await crash("mid-first-stream");
    // Lock file still exists (child could not release it) but its pid is dead;
    // reopening must reclaim rather than fail with SESSION_LOCKED.
    expect(existsSync(join(SESSIONS_DIR, `${id}.lock`))).toBe(true);
    const s = await reopen(id, cwd);
    expect(s.id).toBe(id);
  }, 40_000);
});

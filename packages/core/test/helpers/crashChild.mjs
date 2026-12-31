// Crash-matrix child process. Plain JS so the harness can reach test-only
// internals while running against source core through tsx — a real process we
// can SIGKILL mid-execution, which is
// the only faithful way to test crash recovery: the writer lease keys on pid
// liveness, and in-process simulation can never reclaim it.
//
// Usage: node crashChild.mjs '<scenario-json>'
// Scenario: { sessionId, cwd, scenario, prompt? }
// Prints lifecycle markers to stdout (READY, PROMPT_ACCEPTED). Death by SIGKILL
// is the expected end state for every scenario; exiting 0 or 3 = harness failure.

import { Session } from "../../src/index.ts";
import { existsSync, readdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { sessionPath } from "../../../session-store/src/paths.ts";
import { projectStatePath } from "../../../platform/src/projectState.ts";

if (process.argv.includes("mid-background-subagent") || process.argv[2]?.includes("mid-background-subagent")) {
  process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || "x";
}
const cfg = JSON.parse(process.argv[2]);
const { sessionId, cwd, scenario } = cfg;
const selfPid = process.pid;
let deliverArmed = false;

function die() {
  // SIGKILL: no finally, no cleanup handlers, no lease release — exactly what
  // a real crash/power-loss looks like to the rest of the system.
  process.kill(selfPid, "SIGKILL");
  // Unreachable, but keep the generator suspended if signal delivery is async.
  return new Promise(() => {});
}

class CrashScriptedProvider {
  constructor() {
    this.name = "crash-scripted";
    this.defaultModel = "mock";
    this.smallModel = "mock";
    this.calls = 0;
  }
  async *stream(opts) {
    // Title/summary/memory calls share this provider. They must not consume
    // the crash script or the first-turn prompt never settles.
    if (opts?.auxiliary) {
      yield { kind: "text_delta", messageId: "aux", text: "aux" };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    this.calls += 1;
    const n = this.calls;
    const mid = `m${n}`;
    if (scenario === "before-first-byte") {
      // Crash after durable input admission + execution claim, before the
      // provider produces a single byte.
      await die();
    }
    if (scenario === "mid-first-stream") {
      yield { kind: "text_delta", messageId: mid, text: "partial answer" };
      await die();
    }
    if (scenario === "mid-second-stream") {
      if (n === 1) {
        yield {
          kind: "tool_call",
          messageId: mid,
          toolCall: { type: "tool_use", id: "call_write", name: "write_file", input: { path: "note.txt", content: "hello crash\n" } },
        };
        yield { kind: "done", finishReason: "tool_use" };
        return;
      }
      yield { kind: "text_delta", messageId: mid, text: "second turn partial" };
      await die();
    }
    if (scenario === "mid-bash-side-effect") {
      if (n === 1) {
        // The counter line is cross-process side-effect evidence; the kill
        // lands after the write but before bash (and therefore the tool
        // result) can complete.
        let command = `echo ran >> counter.txt; kill -9 ${selfPid}`;
        if (process.platform === "win32") {
          // cmd.exe has no shell separators/`kill`; use a tiny node script so
          // the write and parent kill work under the default Windows shell.
          const killScript = join(cwd, "crash-kill.cjs");
          writeFileSync(
            killScript,
            `require("node:fs").appendFileSync("counter.txt", "ran\\n");\nprocess.kill(${selfPid}, "SIGKILL");\n`,
            "utf-8",
          );
          command = "node crash-kill.cjs";
        }
        yield {
          kind: "tool_call",
          messageId: mid,
          toolCall: {
            type: "tool_use",
            id: "call_bash",
            name: "bash",
            input: { command },
          },
        };
        yield { kind: "done", finishReason: "tool_use" };
        return;
      }
      yield { kind: "text_delta", messageId: mid, text: "unreachable" };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    if (scenario === "mid-foreground-subagent") {
      if (n === 1) {
        // Dispatch a foreground sub-agent. Its runner builds its provider from
        // config — pointed at a blackhole server that accepts and never
        // responds — so the member is deterministically still running when the
        // timed kill lands.
        yield {
          kind: "tool_call",
          messageId: mid,
          toolCall: {
            type: "tool_use",
            id: "call_task",
            name: "task",
            input: { objective: "inspect the repo forever" },
          },
        };
        yield { kind: "done", finishReason: "tool_use" };
        return;
      }
      yield { kind: "text_delta", messageId: mid, text: "unreachable" };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    if (scenario === "mid-background-subagent") {
      if (n === 1) {
        // Dispatch a BACKGROUND sub-agent: the tool returns immediately while
        // the job keeps running detached. Its provider points at the blackhole
        // server, so the job is deterministically in flight when the timed
        // SIGKILL lands — exactly the stale-running shape reload must seal.
        yield {
          kind: "tool_call",
          messageId: mid,
          toolCall: {
            type: "tool_use",
            id: "call_bg",
            name: "task",
            input: { objective: "watch the repo forever", run: "background" },
          },
        };
        yield { kind: "done", finishReason: "tool_use" };
        return;
      }
      // The turn after dispatch: answer normally so the parent turn completes
      // cleanly and only the background job is in flight at kill time.
      yield { kind: "text_delta", messageId: mid, text: "background job dispatched" };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    if (scenario === "before-tool-started" || scenario === "after-tool-started" || scenario === "after-tool-body-before-result" || scenario === "nested-code-mode-body") {
      if (n === 1) {
        const toolName = scenario === "nested-code-mode-body" ? "code_mode" : "chaos_write";
        const input = scenario === "nested-code-mode-body"
          ? { code: 'await tools.call("chaos_write", { mode: "body" });' }
          : { mode: scenario === "after-tool-started" ? "started" : "body" };
        yield {
          kind: "tool_call",
          messageId: mid,
          toolCall: {
            type: "tool_use",
            id: scenario === "nested-code-mode-body" ? "call_code" : "call_chaos",
            name: toolName,
            input,
          },
        };
        yield { kind: "done", finishReason: "tool_use" };
        return;
      }
      yield { kind: "text_delta", messageId: mid, text: "unreachable" };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    if (scenario === "notice-complete" || scenario === "notice-deliver" || scenario === "notice-ack") {
      if (n === 1 || scenario === "notice-ack") {
        yield { kind: "text_delta", messageId: mid, text: "turn complete" };
        yield { kind: "done", finishReason: "stop" };
        return;
      }
      if (scenario === "notice-deliver") {
        while (!deliverArmed) await new Promise((r) => setTimeout(r, 20));
      }
      // Delivery is in flight: notice-complete hangs so a wake cannot
      // acknowledge the notice before the kill. notice-deliver hangs until the
      // parent wait sees the durable delivery request_input, then SIGKILLs.
      yield { kind: "text_delta", messageId: mid, text: "delivering notice" };
      await new Promise(() => {});
    }
    // Unknown scenario: fail loudly rather than silently pass.
    console.error(`unknown scenario ${scenario}`);
    process.exit(3);
  }
}

function persistedEvents() {
  const path = sessionPath(sessionId);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf-8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

const session = new Session(sessionId, {
  cwd,
  config: {
    provider: "openai",
    model: "mock",
    apiKey: "x",
    baseURL: cfg.blackholePort ? `http://127.0.0.1:${cfg.blackholePort}/v1` : "http://127.0.0.1:9/v1",
    permissionMode: scenario === "before-tool-started" ? "ask" : "yolo",
    sandbox: { mode: "off" },
    autoMemoryEnabled: false,
    stopVerify: "off",
    turnRetries: 2,
  },
  model: "mock",
  provider: new CrashScriptedProvider(),
  pluginRuntimes: false,
  // before-tool-started parks inside the permission gate, after the durable
  // tool_call but before the write-ahead tool_started marker. The never-resolving
  // handler makes that state deterministic; the timed SIGKILL is the crash.
  onPermissionRequest: scenario === "before-tool-started" ? () => new Promise(() => {}) : undefined,
});

await session.lifecycle.init();

// Controlled chaos tool. Registered directly into the live registry by the
// harness (plain JS can reach the TS-private field) so crash timing is exact:
// the tool body itself decides whether the process dies before or after its
// externally visible side effect. `chaos_write` is write-tier and non-idempotent
// by construction (each completed body appends one line).
if (scenario === "before-tool-started" || scenario === "after-tool-started" || scenario === "after-tool-body-before-result" || scenario === "nested-code-mode-body") {
  session.toolRegistry.register({
    name: "chaos_write",
    description: "crash-matrix controlled mutating tool",
    inputSchema: {
      safeParse(input) {
        return { success: true, data: input && typeof input === "object" ? input : {} };
      },
    },
    permission: "write",
    deferredWire: true,
    async execute(input) {
      const mode = input && typeof input === "object" ? input.mode : "body";
      if (mode !== "started") {
        writeFileSync(join(cwd, "chaos-counter.txt"), "ran\n", { flag: "a" });
      }
      await die();
    },
  });
}
// Synchronous write so READY reaches the parent even when the scenario kills
// the process immediately after the first streamed chunk.
writeSync(1, "READY\n");

// Safety net: if the tripwire never fires, fail loudly instead of hanging.
setTimeout(() => {
  console.error("TRIPWIRE_TIMEOUT");
  process.exit(3);
}, scenario.startsWith("notice-") ? 20000 : 15000).unref();

if (
  cfg.killAfterMs &&
  scenario !== "mid-background-subagent" &&
  scenario !== "mid-foreground-subagent" &&
  scenario !== "before-tool-started"
) {
  setTimeout(() => { void die(); }, cfg.killAfterMs);
}

async function waitFor(pred, label) {
  const started = Date.now();
  while (Date.now() - started < 8000) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  console.error(label);
  process.exit(3);
}

if (scenario === "notice-complete" || scenario === "notice-deliver" || scenario === "notice-ack") {
  await session.turns.prompt(cfg.prompt ?? "do the work");
  await waitFor(
    () => persistedEvents().some((e) => e.type === "status" && e.status === "idle") && !session.turns.isBusy(),
    `${scenario}: first turn never went idle`,
  );
  session.deliverBackgroundCompletion({
    sessionId: "sub_notice",
    objective: "crash matrix",
    runSeq: 4,
    summary: "crash-matrix result",
    startedAt: Date.now(),
    finishedAt: Date.now(),
    status: "ok",
  });
  await waitFor(
    () => persistedEvents().some((e) => e.type === "system_notice" && e.id === "bg_4_sub_notice"),
    `${scenario}: notice never persisted`,
  );
  if (scenario === "notice-complete") {
    await die();
  }
  deliverArmed = true;
  // The completion wake may already own the turn; a user prompt would only steer.
  if (!session.turns.isBusy()) void session.turns.prompt("deliver the notice");
  if (scenario === "notice-deliver") {
    await waitFor(
      () => {
        const events = persistedEvents();
        const noticeIdx = events.findIndex((e) => e.type === "system_notice" && e.id === "bg_4_sub_notice");
        return noticeIdx >= 0 && events.slice(noticeIdx + 1).some((e) => e.type === "status" && e.status === "running");
      },
      "notice-deliver: delivery turn never started",
    );
    await die();
  }
  await waitFor(
    () =>
      persistedEvents().some(
        (e) => e.type === "request" && e.ok === true && Array.isArray(e.systemNoticeIds) && e.systemNoticeIds.includes("bg_4_sub_notice"),
      ),
    "notice-ack: receipt never persisted",
  );
  await die();
} else {
  session.turns.prompt(cfg.prompt ?? "do the work").then(
    () => console.log("PROMPT_ACCEPTED"),
    (err) => console.error("PROMPT_REJECTED", err?.message ?? String(err)),
  );
  if (scenario === "before-tool-started" && cfg.killAfterMs) {
    // Wait for the durable tool_call admission before killing; fixed delays
    // race slow host startup on CI.
    const deadline = Date.now() + Math.max(cfg.killAfterMs, 12_000);
    const poll = setInterval(() => {
      let ready = false;
      try {
        ready = persistedEvents().some((e) => e.type === "tool_call" && e.id === "call_chaos");
      } catch {
        /* log may be mid-write */
      }
      if (ready || Date.now() >= deadline) {
        clearInterval(poll);
        void die();
      }
    }, 25);
  }
  if ((scenario === "mid-background-subagent" || scenario === "mid-foreground-subagent") && cfg.killAfterMs) {
    // Wait for the member's write-ahead transcript to exist so the crash lands
    // while the sub-agent is actually in flight, independent of host
    // process-startup speed.
    const subDir = projectStatePath(cwd, "subagents");
    const objective = scenario === "mid-foreground-subagent" ? "inspect the repo forever" : "watch the repo forever";
    const deadline = Date.now() + Math.max(cfg.killAfterMs, 15_000);
    const poll = setInterval(() => {
      let ready = false;
      try {
        ready =
          existsSync(subDir) &&
          readdirSync(subDir)
            .filter((name) => name.endsWith(".jsonl"))
            .some((name) => {
              try {
                return readFileSync(join(subDir, name), "utf-8").includes(objective);
              } catch {
                return false;
              }
            });
      } catch {
        /* directory may be mid-create */
      }
      if (ready || Date.now() >= deadline) {
        clearInterval(poll);
        void die();
      }
    }, 25);
  }
}

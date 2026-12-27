import { PassThrough } from "node:stream";
import type { QuestionRequest } from "@codepilot/core";
import { setUiLocale } from "@codepilot/ui-kit";
import { afterEach, describe, expect, it } from "vitest";
import { runLinearApp, screenReaderRequested } from "../src/linearApp.js";
import type { PendingPermission, PermissionBridge, QuestionBridge } from "../src/ui/controller.js";

interface FakeBridges {
  permissionBridge: PermissionBridge;
  questionBridge: QuestionBridge;
  emitPermission(req: PendingPermission): void;
  emitQuestion(req: QuestionRequest): void;
  decisions: Array<{ requestId: string; resolution: unknown }>;
  answers: Array<{ requestId: string; answers: unknown }>;
}

function fakeBridges(): FakeBridges {
  let permissionListener: ((req: PendingPermission) => void) | undefined;
  let questionListener: ((req: QuestionRequest) => void) | undefined;
  const decisions: FakeBridges["decisions"] = [];
  const answers: FakeBridges["answers"] = [];
  const permissionBridge: PermissionBridge = {
    onPending(listener) {
      permissionListener = listener;
      return () => undefined;
    },
    waitDecision: () => Promise.resolve("deny"),
    resolve(requestId, resolution) {
      decisions.push({ requestId, resolution });
    },
    dismiss() {},
    onDismiss: () => () => undefined,
  };
  const questionBridge: QuestionBridge = {
    onPending(listener) {
      questionListener = listener;
      return () => undefined;
    },
    waitAnswers: () => Promise.resolve({}),
    resolve(requestId, value) {
      answers.push({ requestId, answers: value });
    },
    dismiss() {},
    onDismiss: () => () => undefined,
  };
  return {
    permissionBridge,
    questionBridge,
    emitPermission: (req) => permissionListener?.(req),
    emitQuestion: (req) => questionListener?.(req),
    decisions,
    answers,
  };
}

async function tick(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for linear output");
    await tick(10);
  }
}

function linearHarness() {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  output.on("data", (chunk: Buffer) => {
    text += chunk.toString("utf8");
  });
  let eventListener: ((e: { type: string; [key: string]: unknown }) => void) | undefined;
  const prompts: string[] = [];
  const session = {
    subscribe(listener: (e: { type: string; [key: string]: unknown }) => void) {
      eventListener = listener;
      return () => {
        eventListener = undefined;
      };
    },
    turns: {
      prompt: async (textPrompt: string) => {
        prompts.push(textPrompt);
      },
    },
  };
  return {
    input,
    output,
    text: () => text,
    prompts,
    session,
    emitEvent: (e: { type: string; [key: string]: unknown }) => eventListener?.(e),
  };
}

afterEach(() => {
  setUiLocale("en");
});

describe("linear screen-reader mode", () => {
  it("reports enabled from flag or environment", () => {
    const prev = process.env.CODEPILOT_SCREEN_READER;
    try {
      process.env.CODEPILOT_SCREEN_READER = "";
      expect(screenReaderRequested(false)).toBe(false);
      expect(screenReaderRequested(true)).toBe(true);
      process.env.CODEPILOT_SCREEN_READER = "1";
      expect(screenReaderRequested(false)).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.CODEPILOT_SCREEN_READER;
      else process.env.CODEPILOT_SCREEN_READER = prev;
    }
  });

  it("walks an approval flow linearly: shows reason/provenance/choices, accepts allow, then exits", async () => {
    const h = linearHarness();
    const b = fakeBridges();
    const run = runLinearApp({
      session: h.session,
      permissionBridge: b.permissionBridge,
      questionBridge: b.questionBridge,
      input: h.input,
      output: h.output,
    });
    await waitFor(() => h.text().includes("Prompt>"));
    expect(h.text()).toContain("Screen reader mode");

    b.emitPermission({
      requestId: "perm-1",
      toolName: "bash",
      input: { command: "npm test" },
      reason: "Tool bash will execute a shell command.",
      pluginName: "fmt",
      provenance: { kind: "ask-rule", detail: "Bash(npm test)", ruleScope: "project" },
      alwaysProposal: { rules: ["bash(npm test)"], exact: true },
    });
    await waitFor(() => h.text().includes("Approval needed"));
    expect(h.text()).toContain("Tool bash will execute a shell command.");
    expect(h.text()).toContain('Requested by plugin "fmt".');
    expect(h.text()).toContain('asked by project-config rule "Bash(npm test)" (applies in this project)');
    expect(h.text()).toContain("always grants: bash(npm test) (exact line only)");
    expect(h.text()).toContain("1 Allow  2 Deny  3 Deny with feedback  4 Always this session");

    h.input.write("1\n");
    await waitFor(() => b.decisions.length === 1);
    expect(b.decisions[0]).toEqual({ requestId: "perm-1", resolution: "allow" });

    h.input.write("explain the change\n");
    await waitFor(() => h.prompts.length === 1);
    expect(h.prompts).toEqual(["explain the change"]);
    h.emitEvent({ type: "message", role: "assistant", content: [{ type: "text", text: "Here it is." }] });
    await waitFor(() => h.text().includes("assistant: Here it is."));

    h.input.write("/exit\n");
    await run;
  });

  it("supports deny-with-feedback and questions in linear mode", async () => {
    const h = linearHarness();
    const b = fakeBridges();
    const run = runLinearApp({
      session: h.session,
      permissionBridge: b.permissionBridge,
      questionBridge: b.questionBridge,
      input: h.input,
      output: h.output,
    });
    await waitFor(() => h.text().includes("Prompt>"));
    b.emitPermission({ requestId: "perm-2", toolName: "edit_file", input: {}, reason: "needs approval" });
    await waitFor(() => h.text().includes("Approval needed"));
    h.input.write("3\n");
    await waitFor(() => h.text().includes("Deny and tell the model what to do instead:"));
    h.input.write("edit src/b.ts instead\n");
    await waitFor(() => b.decisions.length === 1);
    expect(b.decisions[0]).toEqual({
      requestId: "perm-2",
      resolution: { decision: "deny", feedback: "edit src/b.ts instead" },
    });

    b.emitQuestion({
      requestId: "q-1",
      source: { kind: "mcp", server: "notes" },
      questions: [{ id: "ok", question: "Continue?" }],
    });
    await waitFor(() => h.text().includes('MCP server "notes" is asking'));
    h.input.write("yes\n");
    await waitFor(() => b.answers.length === 1);
    expect(b.answers[0]).toEqual({ requestId: "q-1", answers: { ok: "yes" } });
    h.input.write("/quit\n");
    await run;
  });

  it("localizes approval, reason, provenance and question copy in Chinese", async () => {
    setUiLocale("zh");
    const h = linearHarness();
    const b = fakeBridges();
    const run = runLinearApp({
      session: h.session,
      permissionBridge: b.permissionBridge,
      questionBridge: b.questionBridge,
      input: h.input,
      output: h.output,
    });
    await waitFor(() => h.text().includes("输入>"));
    expect(h.text()).toContain("读屏线性模式");
    b.emitPermission({
      requestId: "perm-zh",
      toolName: "bash",
      input: {},
      reason: "Tool bash will execute a shell command.",
      pluginName: "fmt",
      provenance: { kind: "ask-rule", detail: "Bash(npm test)", ruleScope: "project" },
      alwaysProposal: { rules: ["bash(npm test)"] },
    });
    await waitFor(() => h.text().includes("需要你的批准"));
    expect(h.text()).toContain("工具 bash 将执行 shell 命令。");
    expect(h.text()).toContain("由插件 “fmt” 请求。");
    expect(h.text()).toContain("触发命令： 由项目配置规则“Bash(npm test)”询问（适用于本项目）");
    expect(h.text()).toContain("始终允许将生效于： bash(npm test)");
    expect(h.text()).toContain("1 允许  2 拒绝  3 拒绝并说明  4 本会话始终允许");
    b.emitQuestion({ requestId: "q-zh", source: { kind: "mcp", server: "notes" }, questions: [{ id: "x", question: "继续？" }] });
    await waitFor(() => h.text().includes("MCP 服务器 “notes” 正在询问"));
    h.input.write("/exit\n");
    await run;
  });
});

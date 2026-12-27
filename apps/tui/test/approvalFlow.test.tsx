// biome-ignore-all lint/suspicious/noControlCharactersInRegex: matching ANSI key bytes is the purpose
// Deterministic Ink input harness for the approval and question flows (no PTY
// dependency): a fake stdin queue drives real useInput handlers and the last
// rendered frame is inspected after each keypress.
import { EventEmitter } from "node:events";
import { permissionDeferredWhileTypingCopy, setUiLocale } from "@codepilot/ui-kit";
import { render } from "ink";
import React from "react";
import { afterEach, describe, expect, it } from "vitest";
import { PermissionPrompt } from "../src/ui/PermissionPrompt.js";
import { QuestionPrompt } from "../src/ui/QuestionPrompt.js";

function harness(el: React.ReactElement) {
  const out = Object.assign(new EventEmitter(), {
    columns: 120,
    rows: 60,
    isTTY: false,
    frames: [] as string[],
    write(chunk: string) {
      this.frames.push(chunk);
      return true;
    },
  });
  const queue: string[] = [];
  const input = Object.assign(new EventEmitter(), {
    isTTY: true,
    isRaw: false,
    setRawMode() {},
    setEncoding() {},
    ref() {},
    unref() {},
    read() {
      return queue.length > 0 ? queue.shift() : null;
    },
  });
  const app = render(el, {
    stdout: out as never,
    stdin: input as never,
    debug: true,
    patchConsole: false,
  });
  const press = (str: string) => {
    queue.push(str);
    input.emit("readable");
  };
  const frame = () => (out.frames.at(-1) ?? "").replace(/\u001b\[[0-9;]*m/g, "");
  return { app, press, frame };
}

async function tick(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  setUiLocale("en");
});

describe("PermissionPrompt keyboard approval flow", () => {
  it("activates allow, deny, always, abort and feedback through real keypresses", async () => {
    const decisions: unknown[] = [];
    const h = harness(
      React.createElement(PermissionPrompt, {
        toolName: "bash",
        input: { command: "rm -rf /tmp/x" },
        reason: "clean up",
        alwaysProposal: { rules: ["bash(rm -rf /tmp/x)"], exact: true },
        onDecide: (d) => decisions.push(d),
      }),
    );
    await tick();
    expect(h.frame()).toContain("Approval needed");
    expect(h.frame()).toContain("Allow once");
    expect(h.frame()).toContain("Deny");
    // Default selection is the safe option (Deny); Enter denies.
    h.press("\r");
    await tick();
    expect(decisions.at(-1)).toBe("deny");

    h.press("y");
    await tick();
    expect(decisions.at(-1)).toBe("allow");

    h.press("a");
    await tick();
    expect(decisions.at(-1)).toBe("always");

    h.press("p");
    await tick();
    expect(decisions.at(-1)).toBe("always-project");

    h.press("g");
    await tick();
    expect(decisions.at(-1)).toBe("always-user");

    h.press("s");
    await tick();
    expect(decisions.at(-1)).toEqual({ decision: "abort" });

    // Arrow navigation moves across the primary row; Deny is rightmost, so
    // Left lands on global-always, and a second Left on project-always.
    h.press("\u001b[D");
    await tick();
    h.press("\r");
    await tick();
    expect(decisions.at(-1)).toBe("always-user");

    // Deny-with-feedback: f opens the editor, typing edits, Esc exits, then
    // re-entering and Enter submits the correction.
    h.press("f");
    await tick();
    expect(h.frame()).toContain("Deny and tell the model what to do instead:");
    expect(h.frame()).toContain("type a correction…");
    h.press("u");
    h.press("s");
    h.press("e");
    h.press(" ");
    h.press("b");
    await tick();
    h.press("\u001b");
    await tick();
    expect(h.frame()).toContain("Allow once");
    h.press("f");
    await tick();
    h.press("x");
    await tick();
    h.press("\r");
    await tick();
    expect(decisions.at(-1)).toEqual({ decision: "deny", feedback: "x" });

    // The parent unmounts after the decision in production; in this harness
    // the prompt stays mounted, so exit feedback mode then deny with Esc.
    h.press("\u001b");
    await tick();
    h.press("\u001b");
    await tick();
    expect(decisions.at(-1)).toBe("deny");
    h.app.unmount();
  });

  it("renders localized reason, provenance, plugin source and always wording", async () => {
    setUiLocale("zh");
    const h = harness(
      React.createElement(PermissionPrompt, {
        toolName: "bash",
        input: { command: "npm test --watch" },
        reason: "Tool bash will execute a shell command.",
        pluginName: "fmt",
        provenance: { kind: "ask-rule", detail: "Bash(npm test *)", ruleScope: "project" },
        alwaysProposal: { rules: ["bash(npm test --watch)"], exact: true, triggers: ["npm test --watch"] },
        onDecide: () => {},
      }),
    );
    await tick();
    const frame = h.frame();
    expect(frame).toContain("需要你的批准");
    expect(frame).toContain("工具 bash 将执行 shell 命令。");
    expect(frame).toContain("由插件 “fmt” 请求。");
    expect(frame).toContain("由项目配置规则“Bash(npm test *)”询问（适用于本项目）");
    expect(frame).toContain("不再询问： npm test --watch （仅限完全相同的命令行）");
    expect(frame).toContain("允许一次");
    expect(frame).toContain("始终允许（项目）");
    expect(frame).toContain("始终允许（全局）");
    expect(frame).toContain("拒绝");
    h.app.unmount();
  });

  it("localizes the deferred-while-typing copy shared with the parent", () => {
    setUiLocale("zh");
    expect(permissionDeferredWhileTypingCopy()).toBe("请先完成输入，审批会在之后出现。");
  });
});

describe("QuestionPrompt keyboard flow", () => {
  it("selects with digits/arrows, supports multi-select toggles and free text", async () => {
    const answers: unknown[] = [];
    const h = harness(
      React.createElement(QuestionPrompt, {
        request: {
          requestId: "q1",
          questions: [
            {
              id: "files",
              question: "Pick files",
              multiSelect: true,
              options: [{ label: "a.ts" }, { label: "b.ts" }],
            },
          ],
        },
        onDone: (a) => answers.push(a),
      }),
    );
    await tick();
    expect(h.frame()).toContain("Pick files");
    // Enter with nothing checked toggles the cursor row instead of submitting.
    h.press("\r");
    await tick();
    expect(answers).toHaveLength(0);
    h.press("2");
    await tick();
    h.press("\r");
    await tick();
    expect(answers.at(-1)).toEqual({ files: ["a.ts", "b.ts"] });
    h.app.unmount();
  });

  it("supports free-text answers and the t escape hatch for single-select", async () => {
    const answers: unknown[] = [];
    const h = harness(
      React.createElement(QuestionPrompt, {
        request: {
          requestId: "q2",
          questions: [
            {
              id: "pick",
              question: "Pick one",
              options: [{ label: "Yes" }, { label: "No" }],
            },
          ],
        },
        onDone: (a) => answers.push(a),
      }),
    );
    await tick();
    expect(h.frame()).toContain("t type");
    h.press("t");
    await tick();
    expect(h.frame()).toContain("(type your answer)");
    h.press("m");
    h.press("a");
    h.press("y");
    await tick();
    h.press("\r");
    await tick();
    expect(answers.at(-1)).toEqual({ pick: "may" });
    h.app.unmount();
  });

  it("localizes prompt chrome and source line in Chinese", async () => {
    setUiLocale("zh");
    const h = harness(
      React.createElement(QuestionPrompt, {
        request: {
          requestId: "q3",
          source: { kind: "mcp", server: "notes" },
          questions: [{ id: "x", question: "继续？" }],
        },
        onDone: () => {},
      }),
    );
    await tick();
    const frame = h.frame();
    expect(frame).toContain("MCP 服务器 “notes” 正在询问");
    expect(frame).toContain("（输入你的回答）");
    expect(frame).toContain("Enter 提交");
    h.app.unmount();
  });
});

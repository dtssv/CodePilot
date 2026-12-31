import { describe, expect, it } from "vitest";

import { formatInput, shellCommandText } from "../src/components/transcript/Steps.js";
import type { ToolRow } from "../src/state/rows.js";
import { classifyInterruptedResult, collapseStructuredReport, formatToolResultForDisplay, interruptedResultKey } from "../src/state/toolResultDisplay.js";
import { ZH } from "../src/zh.js";

const identity = (k: string) => k;

describe("classifyInterruptedResult", () => {
  it("detects outcome-unknown seal", () => {
    const body =
      "[interrupted: the turn was cut off before this tool's result was recorded, so its outcome is " +
      "UNKNOWN — it may not have run, or may have already taken effect. Do NOT blindly re-issue it.]";
    expect(classifyInterruptedResult(body)).toBe("outcome_unknown");
  });

  it("detects not-started seal", () => {
    const body = "[interrupted: the turn was cut off before this tool started running, so it had no effect. " + "It is safe to re-issue the call.]";
    expect(classifyInterruptedResult(body)).toBe("not_started");
  });

  it("detects steer-skipped seal", () => {
    const body =
      "[interrupted: a user message was injected before this tool started, so it had no effect. " + "It is safe to re-issue the call if still needed.]";
    expect(classifyInterruptedResult(body)).toBe("steer_skipped");
  });

  it("ignores ordinary tool output", () => {
    expect(classifyInterruptedResult("exit_code: 0\nok")).toBeNull();
    expect(classifyInterruptedResult(undefined)).toBeNull();
  });

  it("maps kinds to i18n keys", () => {
    expect(interruptedResultKey("not_started")).toContain("never started");
    expect(interruptedResultKey("outcome_unknown")).toContain("outcome unknown");
  });
});

describe("formatToolResultForDisplay", () => {
  it("localizes invalid-arguments wrapper and keeps issue lines", () => {
    const raw =
      "invalid arguments for tool bash:\n" + "  - timeout: Number must be less than or equal to 600000\n" + "Fix the arguments and call the tool again.";
    const d = formatToolResultForDisplay(raw, {
      status: "error",
      translate: identity,
    });
    expect(d.kind).toBe("harness_error");
    expect(d.labelKey).toBe("error");
    expect(d.text).toContain("Invalid arguments for tool $TOOL:".replace("$TOOL", "bash"));
    expect(d.text).toContain("timeout: Number must be less than or equal to 600000");
    expect(d.text).toContain("Fix the arguments and call the tool again.");
  });

  it("localizes permission denied / unknown tool", () => {
    expect(
      formatToolResultForDisplay("permission denied for tool edit_file", {
        status: "error",
        translate: identity,
      }).text,
    ).toBe("Permission denied for tool $TOOL".replace("$TOOL", "edit_file"));
    expect(
      formatToolResultForDisplay("unknown tool: foo_bar", {
        status: "error",
        translate: identity,
      }).text,
    ).toBe("Unknown tool: $TOOL".replace("$TOOL", "foo_bar"));
  });

  it("localizes multiline apply_patch hunk miss", () => {
    const raw =
      'apply failed (no files written): packages/core/src/providers/copilot.ts hunk #1: hunk did not apply: context/removed lines not found. Expected: ["const COPILOT_TOKEN_URL=[REDACTED]","const COPILOT_BASE_URL = \\"https://api.githubcopilot.com\\";"]…\n' +
      "Closest in file:\n" +
      "const COPILOT_TOKEN_URL=[REDACTED];\n" +
      'const COPILOT_BASE_URL = "https://api.githubcopilot.com";';
    const zh = (k: string) =>
      ({
        "apply failed (no files written): $1": "应用失败（未写入文件）：$1",
        "$PATH hunk #$N: $DETAIL": "$PATH hunk #$N：$DETAIL",
        "hunk did not apply: context/removed lines not found. Expected: $1": "hunk 未应用：找不到上下文/删除行。期望：$1",
        "Closest in file:": "文件中最接近的内容：",
      })[k] ?? k;
    const d = formatToolResultForDisplay(raw, {
      status: "error",
      translate: zh,
    });
    expect(d.kind).toBe("harness_error");
    expect(d.text).toContain("应用失败（未写入文件）：");
    expect(d.text).toContain("hunk 未应用：找不到上下文/删除行。期望：");
    expect(d.text).toContain("文件中最接近的内容：");
    expect(d.text).toContain("const COPILOT_BASE_URL");
  });

  it("localizes edit_file identical search/replace", () => {
    const raw = "edit_file failed (validate): edit #1 validate: search and replace are identical — no changes to apply. No changes were written.";
    const zh = (k: string) =>
      ({
        "edit_file failed ($STRATEGY): $DETAIL. No changes were written.": "edit_file 失败（$STRATEGY）：$DETAIL。未写入任何更改。",
        "edit #$N $STRATEGY: $DETAIL": "编辑 #$N $STRATEGY：$DETAIL",
        "search and replace are identical — no changes to apply": "search 与 replace 相同 — 没有可应用的更改",
      })[k] ?? k;
    const d = formatToolResultForDisplay(raw, {
      status: "error",
      translate: zh,
    });
    expect(d.kind).toBe("harness_error");
    expect(d.text).toBe("edit_file 失败（validate）：编辑 #1 validate：search 与 replace 相同 — 没有可应用的更改。未写入任何更改。");
  });

  it("passes through ordinary output", () => {
    const d = formatToolResultForDisplay("exit 0\nok", {
      status: "ok",
      translate: identity,
    });
    expect(d.kind).toBe("raw");
    expect(d.text).toBe("exit 0\nok");
  });

  it("flattens the JSON a sub-agent reported in a task result", () => {
    const raw = [
      "6 sub-agents finished (6 ok).",
      "",
      "### Task 1 (47 steps)",
      "",
      "### Findings",
      "",
      "```json",
      '{ "repo": "cursor-docs", "dimensions": [], "strongestIdeas": ["a"] }',
      "```",
      "",
      "---",
      "",
      "### Task 6 (20 steps)",
      "",
      "```json",
      '{ "repo": "alpha", "dimensions": [], "strongestIdeas": ["b"] }',
      "```",
    ].join("\n");
    const d = formatToolResultForDisplay(raw, {
      status: "ok",
      translate: identity,
      toolName: "task",
    });
    expect(d.text).toContain("repo: cursor-docs");
    expect(d.text).toContain("repo: alpha");
    expect(d.text).toContain("dimensions: (empty)");
    expect(d.text).toContain("### Task 1 (47 steps)");
    expect(d.text).not.toContain("```");
    expect(d.text).not.toContain('"repo":');
  });

  it("leaves a JSON file read verbatim — only sub-agent reports are flattened", () => {
    const raw = '```json\n{ "repo": "x", "a": 1 }\n```';
    expect(
      formatToolResultForDisplay(raw, {
        status: "ok",
        translate: identity,
        toolName: "read_file",
      }).text,
    ).toBe(raw);
    for (const toolName of ["task", "task_batch", "task_team", "team"]) {
      expect(
        formatToolResultForDisplay(raw, {
          status: "ok",
          translate: identity,
          toolName,
        }).text,
      ).toContain("repo: x");
    }
    expect(collapseStructuredReport("plain prose, no braces")).toBe("plain prose, no braces");
  });

  it("salvages a report the spill cut in half", () => {
    // spillHeadTail cuts the body, so the JSON no longer parses and the fence
    // never closes — the common real-world shape of a large fan-out report.
    const raw = [
      "### Task 1 (47 steps)",
      "",
      "```json",
      "{",
      '  "repo": "alpha",',
      '  "dimensions": [',
      "    {",
      '      "name": "loop",',
      "      [... 139,330 chars omitted; full output in artifact art_3eba9957",
    ].join("\n");
    const out = formatToolResultForDisplay(raw, {
      status: "ok",
      translate: identity,
      toolName: "task",
    }).text;
    expect(out).toContain("repo: alpha");
    expect(out).toContain("name: loop");
    expect(out).toContain("dimensions:");
    // Still a pointer to the full output.
    expect(out).toContain("139,330 chars omitted");
    expect(out).not.toContain('"repo":');
    expect(out).not.toMatch(/^\s*\{\s*$/m);
  });

  it("rewrites fs_guard refusals into a short user-facing note", () => {
    const unread =
      "fs_guard: refusing to modify D:\\workspace\\app\\LoopStatus.java — you have not read it in this session. " +
      "Call read_file on it first so your edit is based on its actual current contents, not on memory.";
    const shown = formatToolResultForDisplay(unread, {
      status: "error",
      translate: identity,
    });
    expect(shown.kind).toBe("harness_error");
    expect(shown.text).toBe("Could not change D:\\workspace\\app\\LoopStatus.java: this session has not read the file yet.");
    expect(shown.text).not.toContain("read_file");

    const wrapped = formatToolResultForDisplay(`edit_file failed: ${unread}`, {
      status: "error",
      translate: identity,
    });
    expect(wrapped.text).toContain("LoopStatus.java");
    expect(wrapped.text).not.toContain("fs_guard");

    const dropped =
      "fs_guard: refusing to modify D:\\workspace\\app\\LoopStatus.java — its earlier content was dropped during context compaction. " +
      "Call read_file on it first so the edit is based on its actual current contents, not on memory.";
    const droppedShown = formatToolResultForDisplay(dropped, { status: "error", translate: identity });
    expect(droppedShown.text).toBe(
      "Could not change D:\\workspace\\app\\LoopStatus.java: its earlier content was dropped during context compaction. Re-read it first.",
    );
  });

  it("maps write_file no-op results to the shared copy", () => {
    const shown = formatToolResultForDisplay("write_file: no changes to apply on D:\\workspace\\app\\A.java (content already matched).", {
      status: "ok",
      translate: identity,
    });
    expect(shown.kind).toBe("raw");
    expect(shown.text).toBe("write_file: no changes to apply on D:\\workspace\\app\\A.java (content already matched).");
  });

  it("maps empty to (no output)", () => {
    expect(formatToolResultForDisplay("", { status: "ok", translate: identity }).text).toBe("(no output)");
  });

  it("shows a blocked-call message when the repetition guard refuses a call", () => {
    const raw = "doom_loop: you're repeating a batch of tool calls you already made in the same form (4 recent calls match earlier ones).";
    const shown = formatToolResultForDisplay(raw, { status: "error", translate: identity });
    expect(shown.kind).toBe("harness_error");
    expect(shown.text).toContain("blocked this call");
    const zh = (key: string) => ZH[key] ?? key;
    const localized = formatToolResultForDisplay(raw, { status: "error", translate: zh });
    expect(localized.text).toContain("已阻止本次调用");
  });

  it("localizes capability, schedule, job, and tool errors with real zh entries", () => {
    const zh = (key: string) => ZH[key] ?? key;
    const expectZh = (raw: string, contains: string) => {
      const shown = formatToolResultForDisplay(raw, { status: "error", translate: zh });
      expect(shown.kind).toBe("harness_error");
      expect(shown.text).toContain(contains);
      expect(shown.text).not.toContain(raw.split("\n")[0]!.slice(0, Math.min(24, raw.length)));
    };
    expectZh("ripgrep is required for glob; the packaged binary is missing or failed its integrity check", "ripgrep");
    expectZh('malformed glob pattern "src/[": unterminated class — fix the pattern parameter', "glob 模式格式错误");
    expectZh("unknown job: job_x. No background jobs are running in this session.", "未知任务");
    expectZh('kind=once needs at ("HH:MM", ISO, or "in …")', "kind=once 需要 at");
    expectZh("artifact publish failed: disk full", "产物 publish 失败");
    expectZh("code_mode timed out after 5000ms", "code_mode 在 5000ms 后超时");
  });

  it("maps common tool error prefixes (not raw passthrough)", () => {
    const samples = [
      "permission denied for tool edit_file",
      "tool bash is not allowed in plan mode",
      "path not found: /tmp/x",
      "EISDIR: /tmp is a directory. Use `glob` to find files.",
      "web_fetch refused: private IP",
      "No MCP servers are available.",
      "parse error: bad patch",
      "job j1 is not running (status: exited)",
      "(no matches)",
      "Refused: sub-agent nesting depth 3 would exceed the max",
      "ENOENT: missing.ts (no such file)\nhint: did you mean a.ts?",
      "file too large: big.bin is 99 bytes (0.0 MiB), over the read limit of 10 bytes (0.0 MiB). Use a tighter `startLine`/`maxLines` window, bash (`sed -n`), or raise `maxReadBytes`.",
    ];
    for (const s of samples) {
      const d = formatToolResultForDisplay(s, {
        status: "error",
        translate: identity,
      });
      expect(d.kind === "harness_error" || d.kind === "raw", s).toBeTruthy();
      // Mapped stubs either change kind or rewrite via key (identity keeps English).
      if (d.kind === "raw") {
        // only short ok-stubs like (no matches) are raw+mapped via key equality
        expect(
          ["(no matches)", "(no output)"].some((x) => s === x || d.text.includes(x)),
          s,
        ).toBe(true);
      }
    }
  });
});

describe("formatInput meta", () => {
  it("appends timeout when present", () => {
    expect(formatInput({ command: "echo hi", timeout: 900000 })).toBe("echo hi\n\n(timeout: 900000ms)");
  });

  it("appends path meta for read/edit tools", () => {
    expect(formatInput({ path: "a.ts", offset: 10, limit: 20 })).toBe("a.ts\n\n(offset: 10 · limit: 20)");
  });

  it("leaves bare command alone", () => {
    expect(formatInput({ command: "echo hi" })).toBe("echo hi");
  });

  it("does not stringify a missing input as the word undefined", () => {
    expect(formatInput(undefined)).toBe("");
    expect(formatInput(null)).toBe("");
  });
});

describe("shellCommandText", () => {
  const row = (tool: Partial<ToolRow>): ToolRow => ({ id: "t1", name: "bash", status: "ok", ...tool }) as ToolRow;

  it("uses the command when the call input is present", () => {
    expect(shellCommandText(row({ input: { command: "echo hi" } }))).toBe("echo hi");
  });

  it("falls back to the streamed tail when the call input is missing", () => {
    expect(
      shellCommandText(
        row({
          inputStream: {
            bytes: 8,
            content: {
              member: "command",
              chars: 7,
              lines: 1,
              tail: " echo hi ",
            },
          } as ToolRow["inputStream"],
        }),
      ),
    ).toBe("echo hi");
  });

  it("renders nothing when neither input nor stream is available", () => {
    expect(shellCommandText(row({}))).toBe("");
  });
});

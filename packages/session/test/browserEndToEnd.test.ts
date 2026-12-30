import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { Session } from "../src/session.js";
import { sessionPath } from "../src/sessionUtils.js";
import { resolveBrowserExecutable } from "@codepilot/browser/backendPlaywright.js";

/** Reactive agent double: drives the browser tool chain the way a real agent
 * would — reads each tool result out of the conversation and decides the next
 * call. State machine: open → snapshot → fill user → fill password → click
 * submit → screenshot → explain. */
class BrowserAgentProvider implements ChatProvider {
  readonly name = "browser-agent";
  defaultModel = "mock";
  smallModel = "mock";
  readonly calls: StreamChatOptions[] = [];

  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls.push(opts);
    const results: string[] = [];
    for (const message of opts.messages) {
      for (const block of message.content) {
        if (block.type === "tool_result") results.push(block.content);
      }
    }
    const last = results[results.length - 1] ?? "";
    const step = this.decide(results, last);
    for (const event of step) yield event;
  }

  private decide(results: string[], last: string): StreamEvent[] {
    const call = (id: string, name: string, input: unknown): StreamEvent[] => [
      {
        kind: "tool_call",
        messageId: `m_${id}`,
        toolCall: { type: "tool_use", id, name, input },
      },
      { kind: "done", finishReason: "tool_use" },
    ];
    const text = (t: string): StreamEvent[] => [
      { kind: "text_delta", messageId: "m_final", text: t },
      { kind: "done", finishReason: "stop" },
    ];

    if (results.length === 0) {
      return call("t_open", "browser_open", { url: this.targetUrl });
    }
    if (last.startsWith("opened tab")) {
      const tabId = last.match(/opened tab (tab_\S+)/)?.[1];
      if (!tabId) throw new Error(`no tab id in: ${last}`);
      this.tabId = tabId;
      return call("t_snap", "browser_snapshot", { tab: tabId });
    }
    if (last.includes("[EXTERNAL WEB CONTENT") && last.includes("[e")) {
      const userRef = last.match(/textbox "user" \[(e\d+)\]/)?.[1];
      const passRef = last.match(/textbox "pass" \[(e\d+)\]/)?.[1];
      const submitRef = last.match(/button "sign in" \[(e\d+)\]/)?.[1];
      if (!userRef || !passRef || !submitRef) throw new Error(`refs missing in snapshot: ${last.slice(0, 300)}`);
      this.refs = { userRef, passRef, submitRef };
      return call("t_fillu", "browser_fill", {
        tab: this.tabId,
        ref: userRef,
        text: "alice",
      });
    }
    if (last.startsWith("fill ok") && !this.passwordDone) {
      this.passwordDone = true;
      return call("t_fillp", "browser_fill", {
        tab: this.tabId,
        ref: this.refs!.passRef,
        text: "s3cret",
      });
    }
    if (last.startsWith("fill ok") && this.passwordDone) {
      return call("t_click", "browser_click", {
        tab: this.tabId,
        ref: this.refs!.submitRef,
      });
    }
    if (last.startsWith("click ok")) {
      return call("t_shot", "browser_screenshot", { tab: this.tabId });
    }
    if (last.includes("screenshot of")) {
      return text("login form filled and submitted; screenshot captured");
    }
    return text("done");
  }

  targetUrl = "";
  tabId = "";
  passwordDone = false;
  refs: { userRef: string; passRef: string; submitRef } | undefined;
}

const LOGIN_PAGE = `<!doctype html><html><body>
<h1>fixture login</h1>
<form onsubmit="event.preventDefault();fetch('/submit?u='+encodeURIComponent(document.getElementById('u').value)+'&p='+encodeURIComponent(document.getElementById('p').value));return false">
<label>user <input id="u" type="text"></label>
<label>pass <input id="p" type="password"></label>
<button id="go" type="submit">sign in</button>
</form>
</body></html>`;

const executable = resolveBrowserExecutable({});
const itBrowser = executable ? test : test.skip;

describe("browser end-to-end agent acceptance", () => {
  let server: Server;
  let baseUrl = "";
  const submissions: string[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url?.startsWith("/submit")) {
        submissions.push(req.url);
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("recorded");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(LOGIN_PAGE);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(() => {
    server.close();
  });

  let session: Session | undefined;
  afterEach(async () => {
    if (session) await session.lifecycle.dispose().catch(() => undefined);
    session = undefined;
  });

  itBrowser(
    "scripted agent fills and submits the fixture login form through a real browser",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "cp-browser-e2e-"));
      const provider = new BrowserAgentProvider();
      provider.targetUrl = `${baseUrl}/`;
      const prompts: Array<{ toolName: string }> = [];
      const id = `be2e-${Date.now()}`;
      session = new Session(id, {
        cwd: dir,
        config: {
          provider: "openai",
          model: "mock",
          apiKey: "x",
          permissionMode: "yolo",
          sandbox: { mode: "off" },
          autoCompact: false,
          autoMemoryEnabled: false,
          stopVerify: "off",
          browser: { enabled: true, headless: true, allowLocal: true },
        } as never,
        model: "mock",
        provider,
        pluginRuntimes: false,
        onPermissionRequest: async (req: { toolName: string }) => {
          prompts.push({ toolName: req.toolName });
          return "allow" as const;
        },
      } as never);
      await session.lifecycle.init();
      // Chrome's remote-debugging gate on Windows rejects its temporary
      // profile while USERPROFILE points at the redirected test home.
      const prevUserProfile = process.env.USERPROFILE;
      const prevHome = process.env.HOME;
      if (process.platform === "win32" && process.env.CODEPILOT_REAL_HOME) {
        process.env.USERPROFILE = process.env.CODEPILOT_REAL_HOME;
        process.env.HOME = process.env.CODEPILOT_REAL_HOME;
      }
      try {
        expect(await session.turns.prompt("log into the fixture page", undefined, undefined, { displayAs: "/browser log into the fixture page" })).toBe(
          "started",
        );
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          if (submissions.length > 0 && existsSync(sessionPath(id))) {
            const text = existsSync(sessionPath(id)) ? await import("node:fs").then((fs) => fs.readFileSync(sessionPath(id), "utf-8")) : "";
            if (text.includes("screenshot captured")) break;
          }
        }
      } finally {
        if (prevUserProfile === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = prevUserProfile;
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
      }

      // The form was really submitted in a real browser: the server recorded
      // the credentials the agent typed.
      expect(submissions.length).toBeGreaterThan(0);
      expect(submissions[0]).toContain("u=alice");
      expect(submissions[0]).toContain("p=s3cret");

      // Hard-ask in situ: even in yolo mode the password fill and the submit
      // click reached the human gate; the plain user fill did not.
      const passwordFillPrompt = prompts.find((p) => p.toolName === "browser_fill");
      expect(passwordFillPrompt).toBeTruthy();
      const clickPrompt = prompts.find((p) => p.toolName === "browser_click");
      expect(clickPrompt).toBeTruthy();
      const fillPromptCount = prompts.filter((p) => p.toolName === "browser_fill").length;
      expect(fillPromptCount).toBe(1);
    },
    90000,
  );
});

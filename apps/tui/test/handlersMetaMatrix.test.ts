// Branch-matrix tests for the parser-plumbing command handlers: dispatch
// outcomes, user-bash fire-and-forget error paths, custom-command override
// notes, and busy/idle lifecycle restoration.

import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { setTuiEngineRpc, type TuiEngineRpc } from "../src/engineRpc.js";
import { faceify } from "./sessionFake.js";
import {
  handleNoop,
  handleSystem,
  handleHelp,
  handleUnknownCommand,
  handleSubmitPrompt,
  handleUserBash,
  handleCustomCommand,
} from "../src/ui/app/handlersMeta.js";
import type { SlashCommandHost } from "../src/ui/app/slashTypes.js";

function makeHost(session: Record<string, unknown> = {}) {
  const events: unknown[] = [];
  const host = {
    dispatch: (a: unknown) => events.push(a),
    setShowHelp: vi.fn(),
    session: faceify(session),
  } as unknown as SlashCommandHost;
  return { host, events };
}

function notices(events: unknown[]): string[] {
  return events.filter((e) => (e as { type: string }).type === "set-notice").map((e) => (e as { text: string }).text);
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

describe("simple outcome handlers", () => {
  it("noop returns done with zero side effects", async () => {
    const { host, events } = makeHost();
    const r = await handleNoop({ kind: "noop" }, host);
    expect(r).toEqual({ kind: "done" });
    expect(events).toEqual([]);
  });

  it("system dispatches its text as a notice", async () => {
    const { host, events } = makeHost();
    await handleSystem({ kind: "system", text: "sys text" }, host);
    expect(notices(events)).toEqual(["sys text"]);
  });

  it("help opens the help overlay", async () => {
    const { host } = makeHost();
    await handleHelp({ kind: "help" }, host);
    expect(host.setShowHelp).toHaveBeenCalledWith(true);
  });

  it("unknown command names itself in the notice", async () => {
    const { host, events } = makeHost();
    await handleUnknownCommand({ kind: "unknown-command", name: "wut" }, host);
    expect(notices(events)[0]).toContain("/wut");
    expect(notices(events)[0]).toContain("/help");
  });

  it("submit-prompt surfaces the prompt outcome", async () => {
    const { host, events } = makeHost();
    const r = await handleSubmitPrompt({ kind: "submit-prompt", text: "do it" }, host);
    expect(r).toEqual({ kind: "prompt", text: "do it" });
    expect(events).toEqual([]);
  });
});

describe("handleUserBash fire-and-forget matrix", () => {
  it("runs through session.runUserBash with the exclude flag", async () => {
    const runUserBash = vi.fn(async () => ({}));
    const { host, events } = makeHost({ runUserBash });
    await handleUserBash({ kind: "user-bash", command: "ls", excludeFromContext: true }, host);
    await flush();
    expect(runUserBash).toHaveBeenCalledWith("ls", {
      excludeFromContext: true,
    });
    expect(notices(events)[0]).toBe("Running: ls");
  });

  it("sessions without shell support get the unavailable notice", async () => {
    const { host, events } = makeHost({});
    await handleUserBash({ kind: "user-bash", command: "ls", excludeFromContext: false }, host);
    await flush();
    expect(notices(events)).toContain("shell execution unavailable for this session");
  });

  it("a failing shell command surfaces the error message", async () => {
    const runUserBash = vi.fn(async () => {
      throw new Error("boom");
    });
    const { host, events } = makeHost({ runUserBash });
    await handleUserBash({ kind: "user-bash", command: "ls", excludeFromContext: false }, host);
    await flush();
    expect(notices(events).some((t) => t.includes("boom"))).toBe(true);
  });
});

describe("handleCustomCommand matrix", () => {
  beforeEach(() => {
    const stub = {
      expandCommand: async (_cwd: string, name: string) => {
        if (name === "mcp-missing") throw new Error("MCP not ready — cannot expand prompt command");
        return { prompt: "rendered" };
      },
    } as unknown as TuiEngineRpc;
    setTuiEngineRpc(stub);
  });
  afterEach(() => setTuiEngineRpc(undefined));

  function customResult(over: Record<string, unknown> = {}) {
    return {
      kind: "custom-command" as const,
      commandName: "deploy",
      prompt: "rendered",
      args: "",
      ...over,
    };
  }

  it("happy path: prompt sent, busy/idle lifecycle restored", async () => {
    const prompt = vi.fn(async () => ({}));
    const { host, events } = makeHost({ prompt });
    await handleCustomCommand(customResult(), host);
    expect(prompt).toHaveBeenCalledWith("rendered");
    const types = events.map((e) => (e as { type: string; busy?: boolean; status?: string }).type);
    expect(types[0]).toBe("set-busy");
    expect(types.at(-2)).toBe("set-busy");
    expect((events.at(-2) as { busy: boolean }).busy).toBe(false);
    expect((events.at(-1) as { status: string }).status).toBe("idle");
  });

  it("model + tools overrides are turn-scoped and noted in the notice", async () => {
    const setTurnOverrides = vi.fn();
    const { host, events } = makeHost({
      prompt: async () => ({}),
      setTurnOverrides,
    });
    await handleCustomCommand(customResult({ model: "gpt-x", allowedTools: ["bash", "read"] }), host);
    expect(setTurnOverrides).toHaveBeenCalledWith({
      model: "gpt-x",
      allowedTools: ["bash", "read"],
    });
    expect(notices(events)[0]).toContain("(model: gpt-x, tools: bash, read)");
  });

  it("model-only and tools-only notes format correctly", async () => {
    const { host, events } = makeHost({
      prompt: async () => ({}),
      setTurnOverrides: () => {},
    });
    await handleCustomCommand(customResult({ model: "m1" }), host);
    expect(notices(events)[0]).toContain("(model: m1)");
    const { host: h2, events: e2 } = makeHost({
      prompt: async () => ({}),
      setTurnOverrides: () => {},
    });
    await handleCustomCommand(customResult({ allowedTools: ["bash"] }), h2);
    expect(notices(e2)[0]).toContain("(tools: bash)");
  });

  it("prompt failure surfaces the error and still restores idle", async () => {
    const prompt = vi.fn(async () => {
      throw new Error("prompt boom");
    });
    const { host, events } = makeHost({ prompt });
    await handleCustomCommand(customResult(), host);
    expect(notices(events).some((t) => t.includes("prompt boom"))).toBe(true);
    expect((events.at(-1) as { status: string }).status).toBe("idle");
  });

  it("mcp prompt without a manager reports not-ready without prompting", async () => {
    const prompt = vi.fn(async () => ({}));
    const { host, events } = makeHost({
      prompt,
      getMcpManager: () => undefined,
    });
    await handleCustomCommand(
      customResult({
        commandName: "mcp-missing",
        mcpPrompt: { server: "s", name: "n" },
      }),
      host,
    );
    expect(prompt).not.toHaveBeenCalled();
    expect(notices(events).some((t) => t.includes("MCP not ready"))).toBe(true);
  });
});

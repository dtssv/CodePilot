import { describe, it, expect, vi } from "vitest";
import { parseSlash, interpretSlash } from "../src/state/slashCommands.js";
import type { Codepilot } from "../src/state/useCodepilot.js";

function mockCp(over: Partial<Codepilot> = {}): Codepilot {
  return {
    state: { sessionId: "s1", agentMode: "agent", cwd: "/w" } as never,
    client: {
      sessionCompact: vi.fn(async () => ({ ok: true })),
      sessionClearContext: vi.fn(async () => ({ cleared: true })),
      undoSession: vi.fn(async () => ({
        label: "x",
        restored: [],
        deleted: [],
      })),
      redoSession: vi.fn(async () => ({
        label: "x",
        restored: [],
        deleted: [],
      })),
      initWorkspace: vi.fn(async () => ({
        path: "/w/AGENTS.md",
        created: true,
        skipped: false,
      })),
      gcSessionArtifacts: vi.fn(async () => ({
        removed: 0,
        bytesReclaimed: 0,
        scanned: 0,
        referenced: 0,
      })),
      startSessionGoal: vi.fn(async () => ({
        accepted: true as const,
        running: true,
      })),
      exportSessionTranscript: vi.fn(async () => ({
        format: "markdown" as const,
        body: "# hi",
        suggestedName: "codepilot-session-s1.md",
      })),
      writeWorkspace: vi.fn(async () => ({ path: "x.md", size: 1, hash: "h" })),
      setPermissionMode: vi.fn(async (mode: string) => ({ mode })),
      setPreset: vi.fn(async (preset: string) => ({
        preset,
        permissionMode: "ask",
        sandbox: { mode: "read-only" },
      })),
      describeSessionHooks: vi.fn(async () => ({
        text: "No hooks configured.",
      })),
      sessionIntrospectionInvocationLedger: vi.fn(async () => ({
        entries: [
          {
            invocationId: "outer",
            name: "code_mode",
            outcome: "interrupted",
            recordKind: "canonical",
          },
        ],
      })),
      describeSessionAgents: vi.fn(async () => ({ text: "No custom agents." })),
    } as never,
    setMode: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    send: vi.fn(async () => {}),
    resumeSession: vi.fn(async () => {}),
    ...over,
  } as never;
}

describe("parseSlash", () => {
  it("parses name + args", () => {
    expect(parseSlash("/plan add tests")).toEqual({
      name: "plan",
      args: "add tests",
    });
    expect(parseSlash("/compact")).toEqual({ name: "compact", args: "" });
    expect(parseSlash("hello")).toBeNull();
    expect(parseSlash("/")).toBeNull();
  });
});

describe("interpretSlash — local-first semantics", () => {
  it("/plan with no args switches mode and does NOT forward to the model", async () => {
    const cp = mockCp();
    const out = await interpretSlash("/plan", cp);
    expect(out.handled).toBe(true);
    expect(out.forward).toBeUndefined();
    expect(cp.setMode).toHaveBeenCalledWith("plan");
  });

  it("/plan <text> switches mode AND forwards the text", async () => {
    const cp = mockCp();
    const out = await interpretSlash("/plan refactor the parser", cp);
    expect(out.handled).toBe(true);
    expect(out.forward).toBe("refactor the parser");
    expect(cp.setMode).toHaveBeenCalledWith("plan");
  });

  it("/compact runs a local compaction, no forward", async () => {
    const cp = mockCp();
    const out = await interpretSlash("/compact", cp);
    expect(out.handled).toBe(true);
    expect(out.forward).toBeUndefined();
    // No focus arg given → the optional focus is forwarded as undefined.
    expect((cp.client as never as { sessionCompact: ReturnType<typeof vi.fn> }).sessionCompact).toHaveBeenCalledWith("s1", undefined);
  });

  it("/clear archives context locally, no forward", async () => {
    const cp = mockCp();
    const out = await interpretSlash("/clear", cp);
    expect(out.handled).toBe(true);
    expect((cp.client as never as { sessionClearContext: ReturnType<typeof vi.fn> }).sessionClearContext).toHaveBeenCalled();
  });

  it("an unknown command is NOT handled locally (flows to the model/server)", async () => {
    const cp = mockCp();
    const out = await interpretSlash("/my-custom-prompt do a thing", cp);
    expect(out.handled).toBe(false);
  });

  it("/goal starts a session goal loop locally (no model prompt)", async () => {
    const cp = mockCp();
    const out = await interpretSlash("/goal ship it", cp);
    expect(out.handled).toBe(true);
    expect(out.forward).toBeUndefined();
    expect((cp.client as never as { startSessionGoal: ReturnType<typeof vi.fn> }).startSessionGoal).toHaveBeenCalledWith("s1", "ship it");
    expect(cp.send).not.toHaveBeenCalled();
  });

  it("/browser <task> reports the opt-in browser setting instead of forwarding a turn without browser tools", async () => {
    const base = mockCp();
    const getConfig = vi.fn(async () => ({ browser: { enabled: false } }) as never);
    const cp = mockCp({ client: { ...(base.client as object), getConfig } as never });
    const ui = { setNotice: vi.fn(), openSettings: vi.fn() };
    const out = await interpretSlash("/browser inspect example.com", cp, ui);
    expect(out.handled).toBe(true);
    expect(out.forward).toBeUndefined();
    expect(ui.openSettings).toHaveBeenCalledWith("browser");
    expect(ui.setNotice).toHaveBeenCalledWith("Browser control is off. Enable it in Settings → Browser, then start a new session.");
  });

  it("/browser <task> forwards the browser task once browser control is enabled", async () => {
    const base = mockCp();
    const getConfig = vi.fn(async () => ({ browser: { enabled: true } }) as never);
    const cp = mockCp({ client: { ...(base.client as object), getConfig } as never });
    const out = await interpretSlash("/browser inspect example.com", cp);
    expect(out.handled).toBe(true);
    expect(out.forward).toContain("The user explicitly invoked browser control.");
    expect(out.forward).toContain("Task: inspect example.com");
  });

  it("opens /invocations as a local diagnostics panel", async () => {
    const cp = mockCp();
    const ui = {
      setNotice: vi.fn(),
      openPanel: vi.fn(),
      knownLocalNames: new Set(["invocations"]),
    };
    const out = await interpretSlash("/invocations --interrupted code_mode", cp, ui as never);
    expect(out.handled).toBe(true);
    expect(out.forward).toBeUndefined();
    expect(ui.openPanel).toHaveBeenCalledWith("invocations", "--interrupted code_mode");
    expect(
      (
        cp.client as never as {
          sessionIntrospectionInvocationLedger: ReturnType<typeof vi.fn>;
        }
      ).sessionIntrospectionInvocationLedger,
    ).not.toHaveBeenCalled();
  });

  it("opens /tasks as the background sub-agent center", async () => {
    const cp = mockCp();
    const ui = {
      setNotice: vi.fn(),
      openPanel: vi.fn(),
      knownLocalNames: new Set(["tasks"]),
    };
    const out = await interpretSlash("/tasks", cp, ui as never);
    expect(out.handled).toBe(true);
    expect(out.forward).toBeUndefined();
    expect(ui.openPanel).toHaveBeenCalledWith("tasks", "");
  });

  it("/export invocations requests the derived ledger format", async () => {
    const cp = mockCp();
    const out = await interpretSlash("/export invocations audit.jsonl", cp);
    expect(out.handled).toBe(true);
    expect(
      (
        cp.client as never as {
          exportSessionTranscript: ReturnType<typeof vi.fn>;
        }
      ).exportSessionTranscript,
    ).toHaveBeenCalledWith("s1", "invocations");
    expect((cp.client as never as { writeWorkspace: ReturnType<typeof vi.fn> }).writeWorkspace).toHaveBeenCalledWith(
      "audit.jsonl",
      "# hi",
      undefined,
      undefined,
      "/w",
    );
  });

  it("uses the shared case-insensitive export format grammar", async () => {
    const cp = mockCp();
    const out = await interpretSlash("/export JSON audit.jsonl", cp);
    expect(out.handled).toBe(true);
    expect(
      (
        cp.client as never as {
          exportSessionTranscript: ReturnType<typeof vi.fn>;
        }
      ).exportSessionTranscript,
    ).toHaveBeenCalledWith("s1", "jsonl");
  });

  it("/init scaffolds AGENTS.md locally", async () => {
    const cp = mockCp();
    const out = await interpretSlash("/init", cp);
    expect(out.handled).toBe(true);
    expect((cp.client as never as { initWorkspace: ReturnType<typeof vi.fn> }).initWorkspace).toHaveBeenCalledWith({ force: false });
  });

  it("/resume with an id resumes that session", async () => {
    const cp = mockCp();
    const out = await interpretSlash("/resume abc123", cp);
    expect(out.handled).toBe(true);
    expect(cp.resumeSession).toHaveBeenCalledWith("abc123");
  });

  it("a known LOCAL command this surface can't run is reported, not forwarded", async () => {
    const cp = mockCp();
    const knownLocalNames = new Set(["vim", "web", "exit"]);
    const out = await interpretSlash("/vim on", cp, { knownLocalNames });
    expect(out.handled).toBe(true);
    expect(out.forward).toBeUndefined();
    expect(out.notice).toContain("/vim");
    expect(cp.send).not.toHaveBeenCalled();
  });

  it("a prompt-expanding md command is NOT caught by knownLocalNames (still forwards)", async () => {
    const cp = mockCp();
    const knownLocalNames = new Set(["retry", "goal"]);
    const out = await interpretSlash("/my-custom-prompt do a thing", cp, {
      knownLocalNames,
    });
    expect(out.handled).toBe(false);
  });

  it("plain text is never treated as a command", async () => {
    const cp = mockCp();
    const out = await interpretSlash("just a normal message", cp);
    expect(out.handled).toBe(false);
  });
});

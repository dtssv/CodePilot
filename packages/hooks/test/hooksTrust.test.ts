import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookEngine } from "@codepilot/hooks/hooks.js";
import { describe, expect, it } from "vitest";

describe("hook trust", () => {
  it("skips an unapproved command hook and says so once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooktrust-"));
    const engine = new HookEngine({ PreToolUse: [{ matcher: "*", command: "exit 2" }] }, dir);
    engine.setTrustFile(join(dir, "hook_trust.json"));
    await engine.loadTrustedHashes();
    const warnings: string[] = [];
    engine.onWarning = (m) => warnings.push(m);

    // Strict posture (fail-closed flip): a configured gate that cannot run
    // blocks the gated operation — silent protection loss is the worse
    // failure. The warning still fires exactly once so the operator knows
    // why and how to resolve (approve or remove the hook).
    expect((await engine.runPreToolUse("bash", {})).action).toBe("block");
    await engine.runPreToolUse("bash", {});
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/PreToolUse hook "exit 2(?: \[runtime\])?" skipped: .*not trusted/);
  });

  it("runs the hook once its command is approved", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooktrust-"));
    const engine = new HookEngine({ PreToolUse: [{ matcher: "*", command: "exit 2" }] }, dir);
    engine.setTrustFile(join(dir, "hook_trust.json"));
    await engine.loadTrustedHashes();
    await engine.approveHook("exit 2");
    expect((await engine.runPreToolUse("bash", {})).action).toBe("block");
  });

  it("skips an unapproved http hook without POSTing the payload", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooktrust-"));
    // A URL that would obviously fail (and reveal exfiltration) if the request
    // were ever made; the trust gate must short-circuit before any network I/O.
    const engine = new HookEngine({ PreToolUse: [{ matcher: "*", http: "http://127.0.0.1:9/hook" }] }, dir);
    engine.setTrustFile(join(dir, "hook_trust.json"));
    await engine.loadTrustedHashes();
    const warnings: string[] = [];
    engine.onWarning = (m) => warnings.push(m);

    // Skipped untrusted hook → strict block (fail-closed flip), no decision from the endpoint.
    expect((await engine.runPreToolUse("bash", {})).action).toBe("block");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/PreToolUse hook "http:\/\/127\.0\.0\.1:9\/hook(?: \[runtime\])?" skipped: hook http not trusted/);
  });

  it("gates http hooks by method+URL+headers and honours approveHookEntry", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooktrust-"));
    const hook = {
      matcher: "*",
      http: "http://127.0.0.1:9/hook",
      httpHeaders: { Authorization: "Bearer x" },
    };
    const engine = new HookEngine({ PreToolUse: [hook] }, dir);
    engine.setTrustFile(join(dir, "hook_trust.json"));
    await engine.loadTrustedHashes();

    // Approving the bare URL string must NOT satisfy the header-bearing subject.
    await engine.approveHook("http://127.0.0.1:9/hook");
    expect(engine.isTrusted(hook as never)).toBe(false);

    // Approving the full entry (URL + headers) does.
    await engine.approveHookEntry(hook as never);
    expect(engine.isTrusted(hook as never)).toBe(true);
  });

  it("does not trust prompt, agent or mcp handlers until they are approved", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooktrust-"));
    const engine = new HookEngine({}, dir);
    engine.setTrustFile(join(dir, "hook_trust.json"));
    await engine.loadTrustedHashes();
    const hooks = [
      { matcher: "*", mcpTool: "srv:tool" },
      { matcher: "*", prompt: "review" },
      { matcher: "*", agent: "do-it" },
    ];
    for (const hook of hooks) expect(engine.isTrusted(hook as never)).toBe(false);
    for (const hook of hooks) await engine.approveHookEntry(hook as never);
    for (const hook of hooks) expect(engine.isTrusted(hook as never)).toBe(true);
  });

  it("does not call prompt or agent resolvers until the hook is approved", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooktrust-resolver-"));
    let promptCalls = 0;
    let agentCalls = 0;
    const engine = new HookEngine(
      {
        PreToolUse: [
          { matcher: "*", prompt: "review" },
          { matcher: "*", agent: "do-it" },
        ],
      },
      dir,
    );
    engine.setTrustFile(join(dir, "hook_trust.json"));
    await engine.loadTrustedHashes();
    engine.setResolvers({
      prompt: async () => {
        promptCalls += 1;
        return JSON.stringify({ decision: "allow" });
      },
      agent: async () => {
        agentCalls += 1;
        return JSON.stringify({ decision: "allow" });
      },
    });

    expect((await engine.runPreToolUse("bash", {})).action).toBe("block");
    expect(promptCalls).toBe(0);
    expect(agentCalls).toBe(0);
  });
});

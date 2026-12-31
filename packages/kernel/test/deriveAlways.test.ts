// Tests for the "always allow" grant derivation (server-computed
// proposals), the system-root floor rescoping for sandbox-confined commands,
// and the argv-prefix matching enhancements (host-executable basename
// equivalence, scheduling-wrapper stripping).

import { describe, it, expect } from "vitest";
import { z } from "zod";
import { deriveBashAlwaysRules } from "@codepilot/permissions/deriveAlways.js";
import { alwaysSettleable } from "@codepilot/permissions/permissionRequestBuilder.js";
import { PermissionEngine, matchRule } from "@codepilot/permissions/permissions.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import type { ToolDef } from "../src/types.js";

function makeTool(name: string, permission: "read" | "write" | "execute" | "network"): ToolDef {
  return {
    name,
    description: "",
    inputSchema: z.object({}).passthrough(),
    permission,
    execute: async () => ({ content: "" }),
  };
}

describe("deriveBashAlwaysRules", () => {
  it("generalizes program-table heads so parameter variation stays covered", () => {
    expect(deriveBashAlwaysRules("npm test --watch")).toMatchObject({
      kind: "prefix",
      rules: ["bash(npm test *)"],
    });
    expect(deriveBashAlwaysRules("gh pr create --fill").rules).toEqual(["bash(gh pr create *)"]);
    expect(deriveBashAlwaysRules("docker compose up -d").rules).toEqual(["bash(docker compose up *)"]);
    expect(deriveBashAlwaysRules("aws s3 ls").rules).toEqual(["bash(aws s3 ls *)"]);
    // Unknown programs fall back to the bare program prefix.
    expect(deriveBashAlwaysRules("frobnicator --x").rules).toEqual(["bash(frobnicator *)"]);
  });

  it("splits compound commands into one rule per non-read-only segment", () => {
    const d = deriveBashAlwaysRules("git add -A && npm test");
    expect(d.kind).toBe("prefix");
    expect(d.rules).toContain("bash(npm test *)");
    expect(d.rules).toContain("bash(git add *)");
    expect(d.triggers.length).toBe(2);
  });

  it("skips segments already covered by existing rules and names only what forced the prompt", () => {
    const d = deriveBashAlwaysRules("npm test && npm run build", ["bash(npm test *)"]);
    expect(d.triggers).toEqual(["npm run build"]);
    expect(d.rules).toEqual(["bash(npm run build)"]);
  });

  it("never generalizes interpreter envelopes — the payload is the argument vector", () => {
    for (const cmd of ["node script.js --flag", "node -e 'console.log(1)'", "python3 -c 'print(1)'", "bash -c 'echo hi'", "perl -pi -e s/a/b/ f"]) {
      const d = deriveBashAlwaysRules(cmd);
      expect(d.kind, cmd).toBe("exact");
      expect(d.rules, cmd).toEqual([`bash(${cmd})`]);
    }
  });

  it("never generalizes script-running subcommands (npm run …)", () => {
    const d = deriveBashAlwaysRules("npm run build");
    expect(d.kind).toBe("exact");
    expect(d.rules).toEqual(["bash(npm run build)"]);
  });

  it("refuses any grant for shells whose payload arrives via stdin", () => {
    expect(deriveBashAlwaysRules("sh < script.sh").kind).toBe("none");
    expect(deriveBashAlwaysRules("bash").kind).toBe("none");
    // …but a visible script operand is statically inspectable.
    expect(deriveBashAlwaysRules("bash script.sh").kind).not.toBe("none");
  });

  it("pins destructive programs to the exact line so catastrophic variants re-prompt", () => {
    // `rm -rf node_modules` is not itself table-dangerous, but a wildcard
    // `rm *` would be trusted as precise coverage for `rm -rf ~` — never derive it.
    const d = deriveBashAlwaysRules("rm -rf node_modules");
    expect(d.kind).toBe("exact");
    expect(d.rules).toEqual(["bash(rm -rf node_modules)"]);
    // Same for the git subcommands with force/hard/-fx variants.
    expect(deriveBashAlwaysRules("git push origin main").rules).toEqual(["bash(git push origin main)"]);
    expect(deriveBashAlwaysRules("git reset HEAD~1").rules).toEqual(["bash(git reset HEAD~1)"]);
  });

  it("pins network-egress tools to the exact line (upload protection is per-call)", () => {
    expect(deriveBashAlwaysRules("curl -s http://x.test/a").rules).toEqual(["bash(curl -s http://x.test/a)"]);
  });

  it("exact-falls-back on execution-altering flags and env assignments", () => {
    expect(deriveBashAlwaysRules("find . -exec rm {} \\;").kind).toBe("exact");
    expect(deriveBashAlwaysRules("FOO=bar npm test").kind).toBe("exact");
    expect(deriveBashAlwaysRules("git -c x=y status").kind).toBe("exact");
    expect(deriveBashAlwaysRules("sudo cat f").kind).toBe("exact");
    expect(deriveBashAlwaysRules("xargs rm < list").kind).toBe("exact");
  });

  it("sees through scheduling wrappers: time npm test derives the npm test rule", () => {
    expect(deriveBashAlwaysRules("time npm test").rules).toEqual(["bash(npm test *)"]);
    expect(deriveBashAlwaysRules("timeout 30 npm test").rules).toEqual(["bash(npm test *)"]);
  });

  it("normalizes host-executable paths to the program basename", () => {
    expect(deriveBashAlwaysRules("/usr/bin/git checkout -b x").rules).toEqual(["bash(git checkout *)"]);
  });

  it("dangerous commands narrow to exact-or-nothing", () => {
    const single = deriveBashAlwaysRules("rm -rf ~");
    expect(single.kind).toBe("exact");
    expect(single.rules).toEqual(["bash(rm -rf ~)"]);
    const compound = deriveBashAlwaysRules("rm -rf ~ && echo done");
    expect(compound.kind).toBe("none");
  });

  it("never degenerates subcommand-program invocations to a blanket program prefix", () => {
    // A bare `git` generalizing to `git *` would be trusted as precise coverage
    // for `git push --force` — subcommand programs require their full head.
    expect(deriveBashAlwaysRules("git").kind).toBe("exact");
    expect(deriveBashAlwaysRules("npm --prefix x test").kind).toBe("exact");
    expect(deriveBashAlwaysRules("git checkout -b x").rules).toEqual(["bash(git checkout *)"]);
  });

  it("passes package-manager semantics through the corepack shim", () => {
    expect(deriveBashAlwaysRules("corepack pnpm test").rules).toEqual(["bash(corepack pnpm test *)"]);
    expect(deriveBashAlwaysRules("corepack pnpm run build").kind).toBe("exact");
  });

  it("opaque commands without substitution fall back to one exact line", () => {
    const d = deriveBashAlwaysRules("cat <<'EOF'\nhi\nEOF");
    expect(d.kind).toBe("exact");
    expect(d.rules.length).toBe(1);
  });

  it("refuses any grant when substitution makes the payload runtime-dependent", () => {
    // The exact text `rm -rf $(cat target)` runs a different command once
    // target changes — no text-shaped rule can vouch for it.
    expect(deriveBashAlwaysRules("rm -rf $(cat target.txt)").kind).toBe("none");
    expect(deriveBashAlwaysRules("echo `hostname`").kind).toBe("none");
  });
});

describe("argv-prefix matching enhancements", () => {
  it("equates host-executable paths with the program basename", () => {
    expect(
      matchRule("bash(git status *)", "bash", {
        command: "/usr/bin/git status -s",
      }),
    ).toBe(true);
    expect(matchRule("bash(git *)", "bash", { command: "/usr/bin/git push" })).toBe(true);
  });

  it("strips scheduling wrappers when matching prefix rules", () => {
    expect(matchRule("bash(npm test *)", "bash", { command: "time npm test" })).toBe(true);
    expect(
      matchRule("bash(npm test *)", "bash", {
        command: "timeout 30 npm test --watch",
      }),
    ).toBe(true);
    // …but a non-matching inner command stays non-matching.
    expect(matchRule("bash(npm test *)", "bash", { command: "time npm run build" })).toBe(false);
  });
});

describe("alwaysSettleable", () => {
  it("never offers always against user-authored ask rules (they preempt every grant)", () => {
    expect(alwaysSettleable({ kind: "ask-rule" })).toBe(false);
  });
  it("never offers always against sensitive floors other than dangerous-command", () => {
    expect(alwaysSettleable({ kind: "sensitive-floor", detail: "system-root" })).toBe(false);
    expect(alwaysSettleable({ kind: "sensitive-floor", detail: "sensitive-path" })).toBe(false);
    expect(alwaysSettleable({ kind: "sensitive-floor", detail: "git-metadata" })).toBe(false);
    expect(alwaysSettleable({ kind: "workspace-boundary" })).toBe(false);
    expect(alwaysSettleable({ kind: "sandbox-expand" })).toBe(false);
    expect(alwaysSettleable({ kind: "escalation" })).toBe(false);
  });
  it("offers always for soft default/tool-policy/network asks and precise dangerous commands", () => {
    expect(alwaysSettleable({ kind: "default" })).toBe(true);
    expect(alwaysSettleable({ kind: "tool-policy" })).toBe(true);
    expect(alwaysSettleable({ kind: "network" })).toBe(true);
    expect(alwaysSettleable({ kind: "read-before-write" })).toBe(true);
    expect(
      alwaysSettleable({
        kind: "sensitive-floor",
        detail: "dangerous-command",
      }),
    ).toBe(true);
  });
});

describe("system-root floor rescoping", () => {
  const t = makeTool("bash", "execute");
  it("does not floor system-root mentions when the OS sandbox confines the command", () => {
    const e = new PermissionEngine({ permissionMode: "ask" });
    // Force the OS-enforced flag: the decision logic is platform-independent,
    // while CI hosts without a sandbox backend would otherwise take the
    // unconfined branch under test in the next case.
    e.setSandbox(resolveSandbox({ mode: "workspace-write" }, "/repo"), "/repo", { osEnforced: true });
    // `/usr/bin/time` inside the jail: no write can land, so no mention floor —
    // the sandbox-confined auto-allow carries it instead.
    expect(e.preflight(t, { command: "/usr/bin/time -p echo hi" })).not.toBe("ask");
  });
  it("keeps the system-root floor when there is no OS sandbox", () => {
    const e = new PermissionEngine({ permissionMode: "ask" });
    expect(e.preflight(t, { command: "/usr/bin/time -p echo hi" })).toBe("ask");
  });
  it("keeps the system-root floor for escalation requests even inside a sandbox", () => {
    const e = new PermissionEngine({ permissionMode: "ask" });
    e.setSandbox(resolveSandbox({ mode: "workspace-write" }, "/repo"), "/repo");
    expect(
      e.preflight(t, {
        command: "/usr/bin/time -p echo hi",
        escalate_sandbox: true,
      }),
    ).toBe("ask");
  });
  it("read-only system commands still auto-allow without a sandbox when the read boundary is relaxed", () => {
    const e = new PermissionEngine({ permissionMode: "ask", permissions: { workspaceBoundaryRead: "allow" } });
    expect(e.preflight(t, { command: "ls /usr/bin" })).not.toBe("ask");
  });
});

describe("end-to-end always grants", () => {
  const t = makeTool("bash", "execute");
  it("a derived prefix rule settles future invocations with varying parameters", () => {
    const e = new PermissionEngine({ permissionMode: "ask" });
    const d = deriveBashAlwaysRules("npm test --watch");
    for (const rule of d.rules) e.addSessionRule(rule);
    expect(e.preflight(t, { command: "npm test" })).toMatchObject({
      decision: "allow",
    });
    expect(e.preflight(t, { command: "npm test -u --silent" })).toMatchObject({
      decision: "allow",
    });
    expect(e.preflight(t, { command: "npm run build" })).toBe("ask");
  });

  it("a compound grant covers future recombination of the same segments", () => {
    const e = new PermissionEngine({ permissionMode: "ask" });
    const d = deriveBashAlwaysRules("git add -A && npm test");
    for (const rule of d.rules) e.addSessionRule(rule);
    expect(e.preflight(t, { command: "npm test && git add ." })).toMatchObject({
      decision: "allow",
    });
  });

  it("an exact interpreter grant does not cover parameter variation", () => {
    const e = new PermissionEngine({ permissionMode: "ask" });
    const d = deriveBashAlwaysRules("node script.js --flag");
    for (const rule of d.rules) e.addSessionRule(rule);
    expect(e.preflight(t, { command: "node script.js --flag" })).toMatchObject({
      decision: "allow",
    });
    expect(e.preflight(t, { command: "node script.js --other" })).toBe("ask");
  });

  it("a derived rm grant can never pre-answer a catastrophic rm", () => {
    const e = new PermissionEngine({ permissionMode: "ask" });
    const d = deriveBashAlwaysRules("rm -rf node_modules");
    for (const rule of d.rules) e.addSessionRule(rule);
    expect(e.preflight(t, { command: "rm -rf node_modules" })).toMatchObject({
      decision: "allow",
    });
    expect(e.preflight(t, { command: "rm -rf ~" })).toBe("ask");
    expect(e.preflight(t, { command: "rm -rf otherdir" })).toBe("ask");
  });

  it("buildRequest attaches the proposal for a settleable bash ask", () => {
    const e = new PermissionEngine({ permissionMode: "ask" });
    const req = e.buildRequest("r1", t, { command: "npm test --watch" });
    expect(req.alwaysProposal?.rules).toEqual(["bash(npm test --watch)"]);
    expect(req.alwaysProposal?.exact).toBe(true);
  });

  it("buildRequest marks interpreter-envelope proposals exact rather than omitting them", () => {
    const e = new PermissionEngine({ permissionMode: "ask" });
    const req = e.buildRequest("r1", t, { command: "node script.js" });
    expect(req.alwaysProposal?.exact).toBe(true);
  });

  it("buildRequest omits the proposal when a user-authored ask rule forced the prompt", () => {
    const e = new PermissionEngine({
      permissionMode: "ask",
      permissions: { ask: ["bash(git push *)"] },
    });
    const req = e.buildRequest("r1", t, { command: "git push origin main" });
    expect(req.alwaysProposal).toBeUndefined();
  });

  it("buildRequest omits the proposal for stdin-shell indirect execution", () => {
    const e = new PermissionEngine({ permissionMode: "ask" });
    const req = e.buildRequest("r1", t, { command: "sh < script.sh" });
    expect(req.alwaysProposal).toBeUndefined();
  });
});

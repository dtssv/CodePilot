// Try-first escalation gate: preemptive `escalate_sandbox` (no prior sandboxed
// attempt, no covering grant) is stripped before preflight; evidenced or
// rule-covered escalation passes through. Plus the jail-denial signature
// matrix the failure-driven retry depends on.
import { describe, expect, it } from "vitest";
import { stripPreemptiveEscalation } from "@codepilot/permissions/bashEscalation.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import {
  looksLikeSandboxNetworkDenial,
  looksLikeSandboxWriteDenial,
} from "@codepilot/sandbox/sandbox.js";

describe("stripPreemptiveEscalation", () => {
  const input = { command: "git -C /x fetch", escalate_sandbox: true, justification: "needs host" };

  it("strips escalation with no evidence and no covering grant", () => {
    const r = stripPreemptiveEscalation(input, { covered: false, evidenced: false });
    expect(r.stripped).toBe(true);
    expect(r.input).toEqual({ command: "git -C /x fetch" });
    expect(input.escalate_sandbox).toBe(true); // original object untouched
  });

  it("honors escalation covered by a prior escalation Always grant", () => {
    const r = stripPreemptiveEscalation(input, { covered: true, evidenced: false });
    expect(r.stripped).toBe(false);
    expect(r.input).toBe(input);
  });

  it("honors escalation after a prior sandboxed attempt (evidence)", () => {
    const r = stripPreemptiveEscalation(input, { covered: false, evidenced: true });
    expect(r.stripped).toBe(false);
  });

  it("is a no-op without escalate_sandbox", () => {
    const r = stripPreemptiveEscalation({ command: "ls" }, { covered: false, evidenced: false });
    expect(r.stripped).toBe(false);
    expect(r.input).toEqual({ command: "ls" });
  });

  it("tolerates non-object input", () => {
    expect(stripPreemptiveEscalation("x", { covered: false, evidenced: false }).stripped).toBe(false);
    expect(stripPreemptiveEscalation(undefined, { covered: false, evidenced: false }).stripped).toBe(false);
  });
});

describe("sandboxed bash attempt evidence", () => {
  it("records and probes exact commands with trim normalization", () => {
    const engine = new PermissionEngine();
    expect(engine.hasSandboxedBashAttempt("git fetch")).toBe(false);
    engine.recordSandboxedBashAttempt("  git fetch  ");
    expect(engine.hasSandboxedBashAttempt("git fetch")).toBe(true);
    expect(engine.hasSandboxedBashAttempt("git push")).toBe(false);
  });

  it("ignores empty commands", () => {
    const engine = new PermissionEngine();
    engine.recordSandboxedBashAttempt("   ");
    expect(engine.hasSandboxedBashAttempt("")).toBe(false);
  });
});

// Real-world jail-failure signatures the retry loop must recognize. Collected
// from macOS Seatbelt / Linux bwrap denials of common tools; a miss here means
// the failure-driven retry silently never fires for that tool.
describe("jail denial signature coverage", () => {
  const writeDenials: Array<[string, string]> = [
    ["git index lock", "fatal: Unable to create '/Users/x/repo/.git/index.lock': Permission denied"],
    ["git objects", "fatal: cannot write object file: Operation not permitted"],
    ["cp destination", "cp: /etc/foo: Permission denied"],
    ["cp macos copyfile", "cp: /x/y: Operation not permitted"],
    ["chmod", "chmod: Unable to change file mode on /x: Operation not permitted"],
    ["mkdir", "mkdir: /x: Operation not permitted"],
    ["npm mkdir", "npm ERR! Error: EACCES: permission denied, mkdir '/usr/local/lib/node_modules/x'"],
    ["node open", "Error: EPERM: operation not permitted, open '/Users/x/file'"],
    ["zsh redirect", "zsh: operation not permitted: /Users/x/out.txt"],
    ["python open", "PermissionError: [Errno 1] Operation not permitted: '/x/y'"],
    ["readonly fs", "mv: cannot move 'a' to '/x/b': Read-only file system"],
  ];
  it.each(writeDenials)("write denial: %s", (_label, text) => {
    expect(looksLikeSandboxWriteDenial(text)).toBe(true);
  });

  const networkDenials: Array<[string, string]> = [
    ["curl resolve", "curl: (6) Could not resolve host: example.com"],
    ["ssh connect", "ssh: connect to host github.com port 22: Network is unreachable"],
    ["git fetch ssh net", "ssh: connect to host x port 22: Connection refused"],
    ["node ENOTFOUND", "Error: getaddrinfo ENOTFOUND registry.npmjs.org"],
    ["node ECONNREFUSED", "Error: connect ECONNREFUSED 127.0.0.1:3128"],
    ["wget resolution", "wget: unable to resolve host address 'x' — Temporary failure in name resolution"],
    ["ping", "ping: cannot resolve x: Unknown host — ENETUNREACH"],
  ];
  it.each(networkDenials)("network denial: %s", (_label, text) => {
    expect(looksLikeSandboxNetworkDenial(text)).toBe(true);
  });

  it("ordinary business failures do not look like jail denials", () => {
    expect(looksLikeSandboxWriteDenial("error: tests failed\n1 passing, 2 failing")).toBe(false);
    expect(looksLikeSandboxNetworkDenial("compilation error in main.go:42")).toBe(false);
    expect(looksLikeSandboxWriteDenial("git: 'fetsh' is not a git command. See 'git --help'.")).toBe(false);
  });
});

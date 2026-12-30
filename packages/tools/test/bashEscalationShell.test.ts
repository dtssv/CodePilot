import { describe, expect, it } from "vitest";
import type { ResolvedSandbox, WrappedCommand } from "@codepilot/contracts/sandbox.js";
import { hostEscalationShell } from "../src/bash.js";

function policy(mode: ResolvedSandbox["mode"]): ResolvedSandbox {
  return { mode } as ResolvedSandbox;
}

function wrapped(backend: WrappedCommand["backend"], sandboxed = true): WrappedCommand {
  return { command: "echo hi", sandboxed, backend };
}

describe("host escalation shell selection", () => {
  it("keeps a wsl-bwrap escalated command in the WSL shell to preserve POSIX syntax", () => {
    expect(hostEscalationShell(wrapped("wsl-bwrap"), policy("off"))).toEqual({
      shell: "wsl.exe",
      shellArgs: ["-e", "/bin/sh", "-c"],
    });
  });

  it("returns undefined while the widened policy still keeps the sandbox shell", () => {
    expect(hostEscalationShell(wrapped("wsl-bwrap"), policy("workspace-write"))).toBeUndefined();
  });

  it("uses the default host shell for non-WSL jail drops", () => {
    const shell = hostEscalationShell(wrapped("bwrap"), policy("off"));
    expect(shell).toBeDefined();
    expect(shell?.shell).not.toBe("wsl.exe");
  });
});

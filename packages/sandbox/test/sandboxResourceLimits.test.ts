// Sandboxed commands carry resource blast-radius caps in their shell preamble:
// the filesystem/network jail does not otherwise stop a fork bomb or fd flood
// from consuming the host.

import { describe, expect, it } from "vitest";

import { wrapCommand } from "@codepilot/sandbox/wrap.js";
import type { ResolvedSandbox } from "@codepilot/contracts/sandbox.js";

function policy(): ResolvedSandbox {
  return {
    network: true,
    networkPolicy: { mode: "full", allow: [], allowPorts: [], denyLog: false },
    writableRoots: ["/tmp"],
    writablePaths: ["/tmp"],
    protectedSubpaths: [],
    controlPaths: [],
    tmpWrite: "shared",
    privateTmpDir: "/tmp/cp_rlim_test",
    scratchDir: "/tmp/cp_fixture_scratch",
    strictReadModel: false,
  } as unknown as ResolvedSandbox;
}

describe("resource limit preamble", () => {
  it("caps processes, core dumps and fds ahead of the user command", () => {
    const wrapped = wrapCommand("echo hi", policy(), { backend: "bwrap", slirpPath: null });
    const text = typeof wrapped === "string" ? wrapped : wrapped.command;
    expect(text).toContain("ulimit -c 0");
    expect(text).toContain("ulimit -u 2048");
    expect(text).toContain("ulimit -n 4096");
    const cmdIdx = text.indexOf("echo hi");
    expect(text.indexOf("ulimit -c 0")).toBeLessThan(cmdIdx);
    // Limit failures must never block the command itself.
    expect(text).toMatch(/ulimit -u 2048 2>\/dev\/null/);
  });

  it("preamble composes with command content unchanged", () => {
    const wrapped = wrapCommand("make -j8 install", policy(), { backend: "bwrap", slirpPath: null });
    const text = typeof wrapped === "string" ? wrapped : wrapped.command;
    expect(text).toContain("make -j8 install");
  });
});

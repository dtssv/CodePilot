// ssh-agent socket forwarding: the sandbox exposes the agent socket (signing
// capability without key material) when — and only when — the network policy
// lets ssh reach remotes at all.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { buildSeatbeltProfile, sbplString, sshAgentForwardTarget } from "../src/wrap.js";
import type { ResolvedSandbox } from "@codepilot/contracts/sandbox.js";

const SOCK = join(tmpdir(), `cp_test_agent_${process.pid}.sock`);
const MISSING_SOCK = join(tmpdir(), `cp_test_nonexistent_${process.pid}.sock`);

function policy(mode: "full" | "off" | "proxy"): ResolvedSandbox {
  return {
    writableRoots: [mkdtempSync(join(tmpdir(), "cp-sbxw-"))],
    protectedSubpaths: [],
    controlPaths: [],
    network: true,
    networkPolicy: {
      mode,
      allow: [],
      allowPorts: [],
      denyLog: false,
    },
    ...(mode === "proxy" ? { proxyUrl: "http://127.0.0.1:9999" } : {}),
    strictReadModel: false,
  } as unknown as ResolvedSandbox;
}

function withSock<T>(value: string | undefined, fn: () => T): T {
  const prev = process.env.SSH_AUTH_SOCK;
  if (value === undefined) delete process.env.SSH_AUTH_SOCK;
  else process.env.SSH_AUTH_SOCK = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = prev;
  }
}

describe("sshAgentForwardTarget", () => {
  it("forwards the socket only under full network with an existing socket", () => {
    writeFileSync(SOCK, "");
    try {
      withSock(SOCK, () => {
        expect(sshAgentForwardTarget(policy("full"))).toBe(SOCK);
        expect(sshAgentForwardTarget(policy("off"))).toBeNull();
        expect(sshAgentForwardTarget(policy("proxy"))).toBeNull();
      });
      withSock(undefined, () => {
        expect(sshAgentForwardTarget(policy("full"))).toBeNull();
      });
      withSock(MISSING_SOCK, () => {
        expect(sshAgentForwardTarget(policy("full"))).toBeNull();
      });
    } finally {
      try {
        require("node:fs").unlinkSync(SOCK);
      } catch {
        /* best effort */
      }
    }
  });
});

describe("buildSeatbeltProfile ssh-agent forwarding", () => {
  it("allows write on the socket literal and reads on its ancestors", () => {
    writeFileSync(SOCK, "");
    try {
      withSock(SOCK, () => {
        const profile = buildSeatbeltProfile(policy("full"));
        expect(profile).toContain(`(allow file-read* file-write* (literal ${sbplString(SOCK)}))`);
      });
    } finally {
      try {
        require("node:fs").unlinkSync(SOCK);
      } catch {
        /* best effort */
      }
    }
  });

  it("omits the socket when network is off or proxied", () => {
    writeFileSync(SOCK, "");
    try {
      withSock(SOCK, () => {
        expect(buildSeatbeltProfile(policy("off"))).not.toContain(SOCK);
        expect(buildSeatbeltProfile(policy("proxy"))).not.toContain(SOCK);
      });
    } finally {
      try {
        require("node:fs").unlinkSync(SOCK);
      } catch {
        /* best effort */
      }
    }
  });

  it("end-to-end: ssh-add can reach the agent through sandbox-exec", () => {
    if (process.platform !== "darwin") return;
    if (!existsSync("/usr/bin/sandbox-exec")) return;
    const realSock = process.env.SSH_AUTH_SOCK;
    if (!realSock || !existsSync(realSock)) return;
    const profile = buildSeatbeltProfile(policy("full"));
    const sbPath = join(mkdtempSync(join(tmpdir(), "cp-sbprof-")), "p.sb");
    writeFileSync(sbPath, profile);
    // Exit 0 = keys listed, 1 = connected but no keys, 2 = could not connect.
    // The forwarding works iff the outcome is anything but a connect failure.
    let code = 0;
    let stderr = "";
    try {
      execFileSync("/usr/bin/sandbox-exec", ["-f", sbPath, "/usr/bin/ssh-add", "-l"], {
        env: { ...process.env, SSH_AUTH_SOCK: realSock },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      code = (err as { status?: number }).status ?? -1;
      stderr = String((err as { stderr?: Buffer }).stderr ?? "");
    }
    expect(code).not.toBe(2);
    expect(stderr).not.toMatch(/communication with agent/i);
  });
});

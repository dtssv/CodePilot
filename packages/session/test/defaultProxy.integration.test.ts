// Seatbelt default egress: direct sockets are refused, the allowlist proxy
// admits a host only after it is opened, and a package-manager host expands
// to the registry set.

import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { resolveSandbox, wrapCommand } from "@codepilot/sandbox/sandbox.js";
import { startNetProxy, type RunningNetProxy } from "@codepilot/workspace/netProxy.js";
import { hostsForNetworkApproval } from "@codepilot/permissions/packageRegistries.js";

const exec = promisify(execFile);
const enabled = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

describe.skipIf(!enabled)("default seatbelt proxy egress", () => {
  it("refuses a direct connection and admits a host only after the allowlist opens", {
    timeout: 25_000,
  }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-default-proxy-"));
    let origin: Server | undefined;
    let proxy: RunningNetProxy | undefined;
    try {
      origin = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("origin-ok");
      });
      await new Promise<void>((resolve) => origin!.listen(0, "127.0.0.1", resolve));
      const originPort = (origin.address() as { port: number }).port;
      proxy = await startNetProxy({
        allow: [],
        allowPorts: [originPort],
        allowLocal: true,
      });
      const policy = {
        ...resolveSandbox({ mode: "workspace-write" }, cwd, {
          backend: "seatbelt",
        }),
        proxyUrl: `http://127.0.0.1:${proxy.port}`,
      };
      expect(policy.networkPolicy.mode).toBe("proxy");

      const direct = wrapCommand(
        `curl --noproxy '*' --connect-timeout 2 --max-time 4 -s -o /dev/null -w '%{http_code}' http://127.0.0.1:${originPort}/`,
        policy,
        { backend: "seatbelt" },
      );
      const directRes = await exec("/bin/sh", ["-c", direct.command], {
        cwd,
        timeout: 8_000,
      }).catch((err: { stdout?: string }) => ({
        stdout: err.stdout ?? "",
      }));
      expect(String(directRes.stdout).trim()).not.toMatch(/^[23]\d\d$/);

      const via = wrapCommand(`curl --max-time 4 -s http://127.0.0.1:${originPort}/`, policy, { backend: "seatbelt" });
      const denied = await exec("/bin/sh", ["-c", via.command], {
        cwd,
        timeout: 8_000,
      }).catch((err: { stdout?: string; stderr?: string }) => ({
        stdout: `${err.stdout ?? ""}${err.stderr ?? ""}`,
      }));
      expect(String(denied.stdout)).not.toContain("origin-ok");
      expect(proxy.refusals).toContain("127.0.0.1");

      proxy.setAllow(["127.0.0.1"]);
      const allowed = await exec("/bin/sh", ["-c", via.command], {
        cwd,
        timeout: 8_000,
      });
      expect(allowed.stdout).toContain("origin-ok");
    } finally {
      await proxy?.close();
      await new Promise<void>((resolve) => (origin ? origin.close(() => resolve()) : resolve()));
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("package manager first allow", () => {
  it("opens the registry set for npm, pip, and git hosts", () => {
    expect(hostsForNetworkApproval(["registry.npmjs.org"])).toEqual(expect.arrayContaining(["registry.npmjs.org", "pypi.org"]));
    expect(hostsForNetworkApproval(["pypi.org", "files.pythonhosted.org"]).length).toBeGreaterThan(2);
    expect(hostsForNetworkApproval(["github.com"])).toContain("codeload.github.com");
  });
});

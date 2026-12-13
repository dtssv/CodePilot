// Machine-level compose proof: real sandbox-exec + real curl inside the jail,
// CP's own resolveSandbox/wrapCommand/buildSeatbeltProfile chain, real MITM
// proxy. The sandboxed process must be spawned ASYNCHRONOUSLY: the proxy
// lives in this process's event loop, and a synchronous spawn would freeze
// the very loop that answers CONNECT — a harness deadlock, not a product
// property (in production the proxy is the daemon and commands are separate
// processes).

import { createServer as httpsCreateServer } from "node:https";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadMitmCa, type MitmCa } from "@codepilot/workspace/mitmCa.js";
import { startNetProxy, type RunningNetProxy } from "@codepilot/workspace/netProxy.js";
import { resolveSandbox } from "@codepilot/sandbox/policyResolve.js";
import { buildSeatbeltProfile, wrapCommand } from "@codepilot/sandbox/wrap.js";

const SECRET = "machine-integration-secret-xyz";
const haveSandboxExec = existsSync("/usr/bin/sandbox-exec");

let ca: MitmCa | null = null;
let workDir: string;
let upstream: ReturnType<typeof httpsCreateServer>;
let upstreamPort = 0;
let lastAuth: string | undefined;
let proxy: RunningNetProxy | undefined;

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), "cp-broker-machine-"));
  ca = await loadMitmCa(join(workDir, "ca"));
  if (!ca) return; // openssl absent — tests skip
  const leaf = await ca.leafFor("localhost");
  upstream = httpsCreateServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
    lastAuth = req.headers.authorization as string | undefined;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("upstream-ok");
  });
  await new Promise<void>((r) => upstream.listen(0, r));
  upstreamPort = (upstream.address() as { port: number }).port;
}, 30_000);

afterAll(async () => {
  (upstream as unknown as { closeAllConnections?: () => void })?.closeAllConnections?.();
  upstream?.close();
  await proxy?.close();
  rmSync(workDir, { recursive: true, force: true });
});

function runInSandbox(cwd: string, command: string): Promise<{ stdout: string; code: number }> {
  const policy = resolveSandbox(
    {
      mode: "workspace-write",
      network: {
        mode: "proxy",
        allow: ["localhost"],
        allowPorts: [upstreamPort],
        inject: [{ host: "localhost", env: "CP_MACHINE_SECRET", prefix: "Bearer " }],
      },
    },
    cwd,
  );
  policy.proxyUrl = `http://127.0.0.1:${proxy!.port}`;
  mkdirSync(policy.privateTmpDir, { recursive: true });
  writeFileSync(join(policy.privateTmpDir, "proxy-ca-cert.pem"), ca!.caCertPem);
  writeFileSync(join(policy.privateTmpDir, "proxy-ca-bundle.pem"), ca!.caCertPem);
  const profilePath = join(workDir, "profile.sb");
  writeFileSync(profilePath, buildSeatbeltProfile(policy));
  const wrapped = wrapCommand(command, policy);
  const text = typeof wrapped === "string" ? wrapped : wrapped.command;
  return new Promise((resolve) => {
    // The sandboxed env deliberately omits CP_MACHINE_SECRET: the whole point
    // is that the credential never enters the jail — the host-side proxy
    // reads it from THIS process's environment.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => k !== "CP_MACHINE_SECRET"),
    ) as NodeJS.ProcessEnv;
    execFile(
      "/usr/bin/sandbox-exec",
      ["-f", profilePath, "/bin/sh", "-c", text],
      { encoding: "utf8", timeout: 20_000, env },
      (err, stdout) => {
        resolve({ stdout: String(stdout ?? ""), code: err ? (err as { code?: number }).code ?? 1 : 0 });
      },
    );
  });
}

describe("broker machine integration (real sandbox-exec)", () => {
  it("sandboxed curl reaches upstream through the broker with the credential injected, without the secret in the jail", async () => {
    if (!haveSandboxExec || !ca) return;
    process.env.CP_MACHINE_SECRET = SECRET;
    proxy = await startNetProxy(
      { allow: ["localhost"], allowPorts: [upstreamPort], denyLog: false },
      { ca, rules: [{ host: "localhost", env: "CP_MACHINE_SECRET", prefix: "Bearer " }], upstreamCa: ca.caCertPem },
    );
    const result = await runInSandbox(
      workDir,
      `curl -s -o /dev/null -w '%{http_code}' --max-time 10 https://localhost:${upstreamPort}/v1/test`,
    );
    expect(result.stdout.trim()).toBe("200");
    expect(lastAuth).toBe(`Bearer ${SECRET}`);
  }, 30_000);

  it("egress to non-allowlisted hosts is still denied inside the same jail", async () => {
    if (!haveSandboxExec || !ca || !proxy) return;
    const result = await runInSandbox(
      workDir,
      `curl -s -o /dev/null -w '%{http_code}' --max-time 6 https://example.com/ 2>/dev/null; echo "exit=$?"`,
    );
    expect(result.stdout).toMatch(/exit=[1-9]|403/);
  }, 30_000);
});

// Startup of the per-session egress proxy, including the credential broker:
// when injection rules are configured and openssl is usable, the local CA is
// loaded, its public cert is distributed into the sandbox-readable temp root
// (bare for node's additive channel, combined with system roots for the
// replacing ones), and the proxy is started in TLS-terminating mode for
// brokered hosts. Fail-soft throughout: a broken broker degrades to the plain
// allowlist proxy rather than taking networking down with it.

import { startNetProxy, type NetProxyMitm, type NetProxyEvent } from "./netProxy.js";
import { loadMitmCa } from "./mitmCa.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ResolvedSandbox } from "@codepilot/contracts/sandbox.js";
import type { RunningNetProxy } from "./netProxy.js";
import type { MitmCa } from "./mitmCa.js";

interface NetProxyHost {
  sandboxResolution: ResolvedSandbox;
  setSandboxResolution(value: ResolvedSandbox): void;
  netProxy: RunningNetProxy | null;
  setNetProxy(value: RunningNetProxy | null): void;
  mitmCa: MitmCa | null;
  setMitmCa(value: MitmCa | null): void;
}

const SYSTEM_BUNDLE_PATHS = ["/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/ca-bundle.pem"];

function systemRootBundle(): string {
  for (const p of SYSTEM_BUNDLE_PATHS) {
    try {
      if (existsSync(p)) return readFileSync(p, "utf8");
    } catch {
      /* try the next candidate */
    }
  }
  return "";
}

/** Copy the public CA material into the sandbox-readable private tmp root. */
function distributeCaCert(privateTmpDir: string, caCertPem: string): void {
  try {
    mkdirSync(privateTmpDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(privateTmpDir, "proxy-ca-cert.pem"), caCertPem, {
      mode: 0o644,
    });
    const systemRoots = systemRootBundle();
    if (systemRoots.includes("CERTIFICATE")) {
      writeFileSync(join(privateTmpDir, "proxy-ca-bundle.pem"), `${systemRoots.trimEnd()}\n${caCertPem}`, {
        mode: 0o644,
      });
    }
  } catch {
    /* the env wiring points at missing files — same failure shape as no broker */
  }
}

export async function sessionStartNetProxyIfConfigured(host: NetProxyHost, onEvent?: (e: NetProxyEvent) => void): Promise<void> {
  const pol = host.sandboxResolution.networkPolicy;
  if (pol.mode !== "proxy") return;
  try {
    let mitm: NetProxyMitm | undefined;
    if (pol.inject && pol.inject.length > 0) {
      const ca = await loadMitmCa(join(homedir(), ".codepilot", "proxy-ca"));
      if (ca) {
        mitm = { ca, rules: pol.inject };
        host.setMitmCa(ca);
        distributeCaCert(host.sandboxResolution.privateTmpDir, ca.caCertPem);
      } else {
        process.stderr.write("[session] credential injection configured but openssl is unavailable — brokered hosts will tunnel without injection\n");
      }
    }
    // The proxy port must live inside the span the WFP loopback complement
    // exempts whenever confined commands run through the native Windows
    // network backend — outside it the jail cannot even reach its own proxy.
    const { detectSandboxBackend, proxyNetworkEnforcement, jobObjectLauncherPath, winAclNetProvisioned, sandboxProxyPortRange } = await import(
      "@codepilot/sandbox/sandbox.js"
    );
    const backend = detectSandboxBackend();
    const helper = process.platform === "win32" ? jobObjectLauncherPath() : null;
    const needsSpan = backend === "win32-acl" && helper !== null && winAclNetProvisioned(helper);
    const proxy = await startNetProxy(
      {
        allow: pol.allow,
        allowPorts: pol.allowPorts,
        denyLog: pol.denyLog,
        allowLocal: pol.allowLocal,
      },
      mitm,
      {
        ...(onEvent ? { onEvent } : {}),
        ...(needsSpan ? { portRange: sandboxProxyPortRange() } : {}),
      },
    );
    host.setNetProxy(proxy);
    host.setSandboxResolution({
      ...host.sandboxResolution,
      proxyUrl: `http://127.0.0.1:${proxy.port}`,
      proxyEnforcement: proxyNetworkEnforcement(backend),
    });
  } catch (err) {
    process.stderr.write(`[session] network proxy failed to start: ${(err as Error).message}\n`);
  }
}

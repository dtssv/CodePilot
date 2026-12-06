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
import type { ResolvedSandbox } from "../sandbox/types.js";
import type { RunningNetProxy } from "./netProxy.js";
import type { MitmCa } from "./mitmCa.js";

export interface NetProxyHost {
  sandbox: ResolvedSandbox;
  netProxy: RunningNetProxy | null;
  mitmCa: MitmCa | null;
}

const SYSTEM_BUNDLE_PATHS = [
  "/etc/ssl/cert.pem",
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
];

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
    writeFileSync(join(privateTmpDir, "proxy-ca-cert.pem"), caCertPem, { mode: 0o644 });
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

export async function sessionStartNetProxyIfConfigured(
  host: NetProxyHost,
  onEvent?: (e: NetProxyEvent) => void,
): Promise<void> {
  const pol = host.sandbox.networkPolicy;
  if (pol.mode !== "proxy") return;
  try {
    let mitm: NetProxyMitm | undefined;
    if (pol.inject && pol.inject.length > 0) {
      const ca = await loadMitmCa(join(homedir(), ".codepilot", "proxy-ca"));
      if (ca) {
        mitm = { ca, rules: pol.inject };
        host.mitmCa = ca;
        distributeCaCert(host.sandbox.privateTmpDir, ca.caCertPem);
      } else {
        process.stderr.write(
          "[session] credential injection configured but openssl is unavailable — brokered hosts will tunnel without injection\n",
        );
      }
    }
    host.netProxy = await startNetProxy(
      {
        allow: pol.allow,
        allowPorts: pol.allowPorts,
        denyLog: pol.denyLog,
        allowLocal: pol.allowLocal,
      },
      mitm,
      {
        ...(onEvent ? { onEvent } : {}),
      },
    );
    const { detectSandboxBackend, proxyNetworkEnforcement } = await import("../sandbox/sandbox.js");
    host.sandbox = {
      ...host.sandbox,
      proxyUrl: `http://127.0.0.1:${host.netProxy.port}`,
      proxyEnforcement: proxyNetworkEnforcement(detectSandboxBackend()),
    };
  } catch (err) {
    process.stderr.write(`[session] network proxy failed to start: ${(err as Error).message}\n`);
  }
}

// Local certificate authority for the credential-injecting proxy. The CA
// keypair is generated once per user and persisted under ~/.codepilot with
// 0600 permissions; per-host leaf certificates are minted on demand (openssl
// CLI) and cached in memory for the process lifetime. The CA private key
// never leaves the host process — sandboxed commands see only the public
// cert, distributed through the trust-injection env wiring. Everything here
// is fail-soft: without an openssl binary the broker is simply unavailable
// and CONNECT traffic keeps blind-tunneling.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const OPENSSL_TIMEOUT_MS = 10_000;
const LEAF_MAX_HOSTS_CACHED = 256;

export interface MitmCa {
  /** PEM of the CA certificate — public, safe to hand to sandboxed clients. */
  caCertPem: string;
  /** Mint (or return the cached) leaf keypair for `host`. */
  leafFor(host: string): Promise<{ keyPem: string; certPem: string }>;
}

async function openssl(args: string[]): Promise<string> {
  const { stdout } = await execFileP("openssl", args, {
    timeout: OPENSSL_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    encoding: "utf8",
  });
  return stdout as unknown as string;
}

/** Probe once whether an openssl/LibreSSL binary is usable. */
let probeCache: boolean | null = null;
async function opensslAvailable(): Promise<boolean> {
  if (probeCache !== null) return probeCache;
  try {
    await openssl(["version"]);
    probeCache = true;
  } catch {
    probeCache = false;
  }
  return probeCache;
}

function writePrivate(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* posix bits are advisory on some filesystems */
  }
}

async function generateCa(keyPath: string, certPath: string): Promise<void> {
  await openssl([
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-sha256",
    "-days",
    "3650",
    "-subj",
    "/CN=CodePilot Local Proxy CA",
    "-addext",
    "basicConstraints=critical,CA:TRUE,pathlen:0",
    "-addext",
    "keyUsage=critical,keyCertSign,cRLSign",
  ]);
  try {
    chmodSync(keyPath, 0o600);
  } catch {
    /* best effort */
  }
}

function isIpLiteral(host: string): boolean {
  return /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":");
}

/**
 * Load or create the user's local CA rooted at `dir` (typically
 * `~/.codepilot/proxy-ca`). Returns null when openssl is unavailable or the
 * CA cannot be materialized — callers treat null as "broker disabled".
 */
export async function loadMitmCa(dir: string): Promise<MitmCa | null> {
  if (!(await opensslAvailable())) return null;
  const keyPath = join(dir, "ca-key.pem");
  const certPath = join(dir, "ca-cert.pem");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!existsSync(keyPath) || !existsSync(certPath)) {
      // Mint into a sibling temp name then move into place, so a crashed
      // generation never leaves a half-written pair trusted by clients.
      const tmpKey = join(dir, `.ca-key.${randomBytes(4).toString("hex")}.tmp`);
      const tmpCert = join(dir, `.ca-cert.${randomBytes(4).toString("hex")}.tmp`);
      try {
        await generateCa(tmpKey, tmpCert);
        writePrivate(keyPath, readFileSync(tmpKey, "utf8"));
        writeFileSync(certPath, readFileSync(tmpCert, "utf8"), { mode: 0o644 });
      } finally {
        rmSync(tmpKey, { force: true });
        rmSync(tmpCert, { force: true });
      }
    }
    const caKeyPem = readFileSync(keyPath, "utf8");
    const caCertPem = readFileSync(certPath, "utf8");
    if (!caKeyPem.includes("PRIVATE KEY") || !caCertPem.includes("CERTIFICATE")) return null;
  } catch {
    return null;
  }

  const caCertPem = readFileSync(certPath, "utf8");
  const leafCache = new Map<string, Promise<{ keyPem: string; certPem: string }>>();

  async function mintLeaf(host: string): Promise<{ keyPem: string; certPem: string }> {
    const work = mkdtempSync(join(tmpdir(), "cp-mitm-"));
    try {
      const keyOut = join(work, "leaf-key.pem");
      const csrOut = join(work, "leaf.csr");
      const certOut = join(work, "leaf-cert.pem");
      const san = isIpLiteral(host) ? `IP:${host}` : `DNS:${host}`;
      const extFile = join(work, "ext.cnf");
      writeFileSync(
        extFile,
        "basicConstraints=critical,CA:FALSE\n" +
          "keyUsage=critical,digitalSignature,keyEncipherment\n" +
          "extendedKeyUsage=serverAuth\n" +
          `subjectAltName=${san}\n`,
      );
      await openssl(["req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", keyOut, "-out", csrOut, "-subj", `/CN=${host}`]);
      // Random 128-bit serial instead of -CAcreateserial: concurrent mints
      // would race the shared .srl counter file, and random serials are
      // collision-safe by construction.
      const serial = `0x${randomBytes(16).toString("hex")}`;
      await openssl([
        "x509",
        "-req",
        "-in",
        csrOut,
        "-CA",
        certPath,
        "-CAkey",
        keyPath,
        "-set_serial",
        serial,
        "-out",
        certOut,
        "-sha256",
        "-days",
        "825",
        "-extfile",
        extFile,
      ]);
      return {
        keyPem: readFileSync(keyOut, "utf8"),
        certPem: readFileSync(certOut, "utf8"),
      };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  return {
    caCertPem,
    leafFor(host: string): Promise<{ keyPem: string; certPem: string }> {
      const key = host.toLowerCase();
      const hit = leafCache.get(key);
      if (hit) return hit;
      const pending = mintLeaf(key);
      // Cache failures too ephemerally: a broken mint must not poison the host
      // forever, but concurrent connects share one openssl run.
      leafCache.set(key, pending);
      pending.catch(() => leafCache.delete(key));
      if (leafCache.size > LEAF_MAX_HOSTS_CACHED) {
        const oldest = leafCache.keys().next().value;
        if (oldest !== undefined) leafCache.delete(oldest);
      }
      return pending;
    },
  };
}

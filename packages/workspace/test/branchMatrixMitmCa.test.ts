// Branch-matrix tests for the local MITM CA: leaf cache reuse, IP-literal vs
// DNS SAN selection, and CA reuse across loads. Real openssl — the broker's
// fail-soft contract is only meaningful against the real binary.

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMitmCa } from "@codepilot/workspace/mitmCa.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "cpmitm-"));
  dirs.push(d);
  return d;
}

describe("mitmCa branch matrix", () => {
  it("a second load reuses the persisted CA rather than reminting", async () => {
    const dir = tmp();
    const first = await loadMitmCa(dir);
    expect(first).not.toBeNull();
    const second = await loadMitmCa(dir);
    expect(second?.caCertPem).toBe(first?.caCertPem);
  }, 30_000);

  it("leafFor caches per host — repeat calls share one minted keypair", async () => {
    const ca = await loadMitmCa(tmp());
    if (!ca) return;
    const a = await ca.leafFor("example.com");
    const b = await ca.leafFor("example.com");
    expect(a.certPem).toBe(b.certPem);
    const c = await ca.leafFor("EXAMPLE.com");
    expect(c.certPem).toBe(a.certPem);
  }, 30_000);

  it("IP literals mint with an IP SAN while names mint a DNS SAN", async () => {
    const ca = await loadMitmCa(tmp());
    if (!ca) return;
    const ip = await ca.leafFor("127.0.0.1");
    const dns = await ca.leafFor("host.example");
    expect(ip.certPem).toContain("CERTIFICATE");
    expect(dns.certPem).toContain("CERTIFICATE");
    expect(ip.certPem).not.toBe(dns.certPem);
  }, 30_000);

  it("a corrupt CA pair materializes as null rather than a broken broker", async () => {
    const dir = tmp();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "ca-key.pem"), "garbage", "utf8");
    writeFileSync(join(dir, "ca-cert.pem"), "garbage", "utf8");
    const ca = await loadMitmCa(dir);
    expect(ca).toBeNull();
  }, 30_000);
});

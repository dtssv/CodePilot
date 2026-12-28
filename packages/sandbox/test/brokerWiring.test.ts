// Composition-level wiring: inject rules must survive config resolution and
// produce the CA trust exports in the wrapped command — the pieces are unit
// tested; this pins the chain that connects them.

import { describe, expect, it } from "vitest";

import { resolveSandbox } from "@codepilot/sandbox/policyResolve.js";
import { wrapCommand } from "@codepilot/sandbox/wrap.js";

describe("credential broker wiring", () => {
  it("inject rules flow from config through resolution into the policy", () => {
    const resolved = resolveSandbox(
      {
        mode: "workspace-write",
        network: {
          mode: "proxy",
          allow: ["api.github.com"],
          inject: [{ host: "api.github.com", env: "GITHUB_TOKEN", prefix: "Bearer " }],
        },
      },
      "/tmp",
    );
    expect(resolved.networkPolicy.inject).toHaveLength(1);
    expect(resolved.networkPolicy.inject![0]!.host).toBe("api.github.com");
  });

  it("wrapped command carries proxy exports and CA trust vars when brokered", () => {
    const resolved = resolveSandbox(
      {
        mode: "workspace-write",
        network: {
          mode: "proxy",
          allow: ["api.github.com"],
          inject: [{ host: "api.github.com", env: "GITHUB_TOKEN" }],
        },
      },
      "/tmp",
    );
    const withProxy = { ...resolved, proxyUrl: "http://127.0.0.1:49999" };
    const wrapped = wrapCommand("curl https://api.github.com", withProxy, { backend: "bwrap", slirpPath: null });
    const text = typeof wrapped === "string" ? wrapped : wrapped.command;
    // Proxy routing present.
    expect(text).toContain("HTTPS_PROXY=");
    // CA trust wiring present: additive node channel + replacing channels.
    expect(text).toContain("NODE_EXTRA_CA_CERTS=");
    expect(text).toContain("proxy-ca-cert.pem");
    expect(text).toContain("SSL_CERT_FILE=");
    expect(text).toContain("proxy-ca-bundle.pem");
    expect(text).toContain("GIT_SSL_CAINFO=");
  });

  it("no inject rules → no CA trust vars (blind tunnels verify real certs)", () => {
    const resolved = resolveSandbox(
      {
        mode: "workspace-write",
        network: { mode: "proxy", allow: ["api.github.com"] },
      },
      "/tmp",
    );
    const withProxy = { ...resolved, proxyUrl: "http://127.0.0.1:49999" };
    const wrapped = wrapCommand("curl https://api.github.com", withProxy, { backend: "bwrap", slirpPath: null });
    const text = typeof wrapped === "string" ? wrapped : wrapped.command;
    expect(text).toContain("HTTPS_PROXY=");
    expect(text).not.toContain("SSL_CERT_FILE");
    expect(text).not.toContain("NODE_EXTRA_CA_CERTS");
  });
});

// Peer-inspired hardening: write-side carve-out of credential metadata dirs
// inside the OS jail (aws` credential_process lesson) and fine-grained
// ~/.ssh public-key read exemptions (claude shape).

import { describe, expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sensitivePathHit, isSshPublicFile } from "@codepilot/sandbox/sensitivePaths.js";
import { credentialMetadataUnderRoots } from "@codepilot/sandbox/policyResolve.js";

const HOME = homedir();
mkdirSync(join(HOME, ".ssh"), { recursive: true });

describe("credential metadata write carve-out", () => {
  it("lists credential dirs that fall under a writable root", () => {
    // Home itself as a writable root contains all four dirs.
    // Only existing dirs are listed (bwrap ro-bind of a missing path would
    // fail the whole wrap) — .ssh exists on virtually every dev machine.
    const hit = credentialMetadataUnderRoots([HOME]);
    expect(hit).toContain(join(HOME, ".ssh"));
    for (const p of hit) {
      expect([".ssh", ".aws", ".gnupg", ".kube"]).toContainEqual(p.slice(HOME.length + 1));
    }
  });

  it("lists nothing when the writable root is an unrelated project", () => {
    expect(credentialMetadataUnderRoots(["/tmp/some-project"])).toEqual([]);
  });

  it("does not list paths under a nonexistent root-and-dir combination", () => {
    expect(credentialMetadataUnderRoots([])).toEqual([]);
  });
});

describe("~/.ssh public-key read exemptions", () => {
  it("known_hosts, allowed_signers and *.pub are exempt from the read floor", () => {
    expect(sensitivePathHit(join(HOME, ".ssh", "known_hosts"), "read", "/tmp")).toBeNull();
    expect(sensitivePathHit(join(HOME, ".ssh", "allowed_signers"), "read", "/tmp")).toBeNull();
    expect(sensitivePathHit(join(HOME, ".ssh", "id_ed25519.pub"), "read", "/tmp")).toBeNull();
    expect(isSshPublicFile(join(HOME, ".ssh", "github.pub"))).toBe(true);
  });

  it("private keys, config and authorized_keys stay denied", () => {
    for (const f of ["id_ed25519", "id_rsa", "config", "authorized_keys", "cert.pem"]) {
      expect(sensitivePathHit(join(HOME, ".ssh", f), "read", "/tmp")).not.toBeNull();
    }
  });

  it("nested paths under ~/.ssh stay denied even with public-looking names", () => {
    expect(sensitivePathHit(join(HOME, ".ssh", "config.d", "keys.pub"), "read", "/tmp")).not.toBeNull();
  });

  it("the write floor is unaffected by the read exemption", () => {
    expect(sensitivePathHit(join(HOME, ".ssh", "known_hosts"), "write", "/tmp")).not.toBeNull();
  });
});

describe("provider key env scrubbing", () => {
  it("AI provider keys are scrubbed even without excludeSecrets", async () => {
    const { shellEnvAllowed } = await import("@codepilot/sandbox/wrap.js");
    for (const k of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "MOONSHOT_API_KEY", "DASHSCOPE_API_KEY"]) {
      expect(shellEnvAllowed(k, undefined), k).toBe(false);
    }
    // Ordinary config and non-provider tooling vars stay visible by default.
    expect(shellEnvAllowed("NPM_CONFIG_REGISTRY", undefined)).toBe(true);
    expect(shellEnvAllowed("EDITOR", undefined)).toBe(true);
    // Generic secret scrubbing remains opt-in.
    expect(shellEnvAllowed("MYAPP_API_KEY", undefined)).toBe(true);
    expect(shellEnvAllowed("MYAPP_API_KEY", { excludeSecrets: true })).toBe(false);
  });

  it("passthrough explicitly overrides the provider scrub", async () => {
    const { shellEnvAllowed } = await import("@codepilot/sandbox/wrap.js");
    expect(shellEnvAllowed("OPENAI_API_KEY", { passthrough: ["OPENAI_API_KEY"] })).toBe(true);
    expect(shellEnvAllowed("OPENAI_API_KEY", { passthrough: ["OPENAI_*"] })).toBe(true);
  });
});

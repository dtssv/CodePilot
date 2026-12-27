// Leaf-ownership characterization for secret redaction — the security-critical
// invariant: credentials in tool results must never reach session JSONL,
// artifacts, or the model echo. False positives are acceptable by design;
// false negatives are failures — so the positive lane matters most.
import { describe, expect, test } from "vitest";
import { redactSecrets, containsSecretShape } from "../src/redact.js";

describe("redactSecrets — positive lane: every documented shape is redacted", () => {
  const cases: Array<[string, string, string]> = [
    ["aws-access-key", "aws key AKIAIOSFODNN7EXAMPLE end", "[REDACTED:aws-access-key]"],
    ["anthropic-key", "key sk-ant-api03-abcdefgh1234567890xyz end", "[REDACTED:anthropic-key]"],
    ["openai-key", "key sk-abcdefgh1234567890abcdefgh12 end", "[REDACTED:openai-key]"],
    ["openai-proj-key", "key sk-proj-abcdefgh1234567890abcd end", "[REDACTED:openai-key]"],
  ];
  for (const [label, input, marker] of cases) {
    test(`${label} is replaced by its kind-naming marker`, () => {
      const out = redactSecrets(input);
      expect(out).toContain(marker);
      expect(out).not.toMatch(/AKIA[0-9A-Z]{16}|sk-(ant-|proj-)?[A-Za-z0-9_-]{20,}/);
    });
  }

  test("private key blocks are redacted wholesale, body included", () => {
    const pem = `-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA7\n-----END RSA PRIVATE KEY-----`;
    const out = redactSecrets(pem);
    expect(out).toContain("[REDACTED:private-key]");
    expect(out).not.toContain("MIIEowIBAAKCAQEA7");
  });

  test("github tokens are redacted", () => {
    const out = redactSecrets("token ghp_abcdefgh1234567890abcdefgh12345678 end");
    expect(out).not.toContain("ghp_abcdefgh");
  });
});

describe("redactSecrets — negative lane and invariants", () => {
  test("ordinary prose, code and non-secret shapes pass through untouched", () => {
    for (const benign of [
      "the quick brown fox",
      "const x = await fetch(url);",
      "sk-short",
      "AKIA-too-short",
      "a private key discussion without any key material",
    ]) {
      expect(redactSecrets(benign)).toBe(benign);
    }
  });

  test("redaction is idempotent — applying twice never double-marks", () => {
    const once = redactSecrets("key AKIAIOSFODNN7EXAMPLE end");
    expect(redactSecrets(once)).toBe(once);
  });

  test("containsSecretShape agrees with redaction on both lanes", () => {
    expect(containsSecretShape("key AKIAIOSFODNN7EXAMPLE end")).toBe(true);
    expect(containsSecretShape("nothing here")).toBe(false);
  });

  test("caller-supplied extra patterns apply after builtins", () => {
    const extra = [
      {
        name: "custom",
        re: /MYSECRET\d+/g,
        replace: "[REDACTED:custom]",
      } as const,
    ];
    expect(redactSecrets("value MYSECRET123 end", extra)).toContain("[REDACTED:custom]");
    expect(redactSecrets("value MYSECRET123 end")).toContain("MYSECRET123");
  });
});

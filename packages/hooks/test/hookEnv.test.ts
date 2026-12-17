import { describe, expect, it } from "vitest";
import { runCommandHook } from "@codepilot/hooks/hooks-handlers.js";

describe("command hook environment", () => {
  it("strips credential-shaped variables by default", async () => {
    process.env.HOOK_TEST_API_KEY = "secret-value";
    process.env.HOOK_TEST_PLAIN = "plain-value";
    try {
      const res = await runCommandHook(
        'echo "key=$HOOK_TEST_API_KEY plain=$HOOK_TEST_PLAIN"',
        {},
        process.cwd(),
      );
      expect(res.stdout).toContain("key= plain=plain-value");
    } finally {
      delete process.env.HOOK_TEST_API_KEY;
      delete process.env.HOOK_TEST_PLAIN;
    }
  });

  it("envPassthrough re-admits a named credential variable", async () => {
    process.env.HOOK_TEST_API_KEY = "secret-value";
    try {
      const res = await runCommandHook(
        'echo "key=$HOOK_TEST_API_KEY"',
        {},
        process.cwd(),
        10_000,
        undefined,
        ["HOOK_TEST_API_KEY"],
      );
      expect(res.stdout).toContain("key=secret-value");
    } finally {
      delete process.env.HOOK_TEST_API_KEY;
    }
  });
});

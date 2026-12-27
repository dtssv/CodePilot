import { describe, expect, it } from "vitest";
import {
  classifyProviderError,
  classifyProviderFailure,
  errorCauseCodes,
  formatProviderError,
  isCertificateFailure,
  isTransientError,
} from "@codepilot/contracts/provider.js";
import { errorRecoveryCopy } from "@codepilot/contracts/errorRecovery.js";
import { fetchWithRetry } from "../src/retry.js";

function tlsError(): Error {
  const cause = Object.assign(new Error("unable to verify the first certificate"), {
    code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  });
  return Object.assign(new Error("fetch failed"), { cause });
}

describe("certificate transport failures", () => {
  it("reads cause.code instead of the generic fetch wrapper", () => {
    const err = tlsError();
    expect(errorCauseCodes(err)).toContain("UNABLE_TO_VERIFY_LEAF_SIGNATURE");
    expect(formatProviderError(err)).toContain("UNABLE_TO_VERIFY_LEAF_SIGNATURE");
    expect(isCertificateFailure(err)).toBe(true);
    expect(classifyProviderError(err)).toBe("fatal");
    expect(isTransientError("fetch failed")).toBe(true);
    expect(classifyProviderFailure("fetch failed UNABLE_TO_VERIFY_LEAF_SIGNATURE")).toBe("fatal");
  });

  it("does not retry a certificate failure", async () => {
    let calls = 0;
    await expect(
      fetchWithRetry(
        "https://example.invalid",
        {},
        {
          fetch: (async () => {
            calls += 1;
            throw tlsError();
          }) as typeof fetch,
          maxRetries: 3,
          baseDelayMs: 1,
        },
      ),
    ).rejects.toThrow(/fetch failed/);
    expect(calls).toBe(1);
  });

  it("returns a certificate fix hint", () => {
    expect(errorRecoveryCopy("fetch failed UNABLE_TO_VERIFY_LEAF_SIGNATURE")).toMatch(/NODE_EXTRA_CA_CERTS/);
  });
});

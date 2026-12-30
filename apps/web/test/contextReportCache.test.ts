// Context-report fetch dedupe shared between the footer gauge and sidebar panel.
import { describe, expect, it } from "vitest";
import { loadSessionContextReport } from "../src/state/context.js";
import type { ContextReport } from "../src/protocol/client.js";

function report(token: number): ContextReport {
  return {
    totalTokens: token,
    sentTokens: token,
    providerInputTokens: 0,
    window: 100,
    triggerThreshold: 80,
    triggerFraction: 0.8,
    usagePercent: token,
    autoCompactEnabled: true,
    byEventType: [],
    byCategory: [],
    topFileReads: [],
    duplicateReads: [],
  };
}

describe("loadSessionContextReport", () => {
  it("shares one request for the same client/session/refresh key", async () => {
    let calls = 0;
    let resolve!: (r: ContextReport) => void;
    const client = {
      sessionContextReport: () => {
        calls++;
        return new Promise<ContextReport>((r) => {
          resolve = r;
        });
      },
    };
    const a = loadSessionContextReport(client, "s1", "k1");
    const b = loadSessionContextReport(client, "s1", "k1");
    expect(b).toBe(a);
    expect(calls).toBe(1);
    resolve(report(1));
    await expect(a).resolves.toMatchObject({ totalTokens: 1 });

    const c = loadSessionContextReport(client, "s1", "k2");
    expect(calls).toBe(2);
    expect(c).not.toBe(a);
    resolve(report(2));
    await expect(c).resolves.toMatchObject({ totalTokens: 2 });
  });

  it("evicts a failed request so a later refresh retries", async () => {
    let calls = 0;
    const client = {
      sessionContextReport: async () => {
        calls++;
        if (calls === 1) throw new Error("boom");
        return report(3);
      },
    };
    await expect(loadSessionContextReport(client, "s1", "k1")).rejects.toThrow("boom");
    await expect(loadSessionContextReport(client, "s1", "k1")).resolves.toMatchObject({ totalTokens: 3 });
    expect(calls).toBe(2);
  });
});

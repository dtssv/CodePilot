import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyUpdate, checkForUpdate, runUpdateCheck } from "../src/selfUpdate.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "cp-config-update-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function updateFetch(): typeof fetch {
  const body = Buffer.from([1, 2, 3]);
  const digest = createHash("sha256").update(body).digest("hex");
  const sums = ["core", "protocol", "tui"].map((name) => `${digest}  codepilot-${name}-9.9.9.tgz`).join("\n");
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/releases/latest")) {
      return { ok: true, json: async () => ({ tag_name: "v9.9.9" }) } as Response;
    }
    if (url.endsWith("SHA256SUMS.txt")) {
      return { ok: true, arrayBuffer: async () => new TextEncoder().encode(sums).buffer } as Response;
    }
    if (url.endsWith(".tgz")) {
      return { ok: true, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) } as Response;
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
}

describe("selfUpdate attestation failure", () => {
  it("refuses to install when verifyAttestation rejects", async () => {
    const root = tempRoot();
    const fetchImpl = updateFetch();
    const check = await checkForUpdate({ installRoot: root, fetchImpl });
    expect(check?.available).toBe(true);

    const verify = vi.fn((file: string, repo: string) => {
      throw new Error(`update signature check failed for ${file}: no attestation in ${repo}`);
    });
    await expect(
      applyUpdate(check!, {
        installRoot: root,
        fetchImpl,
        log: () => undefined,
        verifyAttestation: verify,
      }),
    ).rejects.toThrow(/update signature check failed/);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(verify.mock.calls[0]?.[1]).toBe("dtssv/CodePilot");
    // Nothing was installed and no applied-version state was recorded.
    expect(existsSync(join(root, "update-state.json"))).toBe(false);
  });

  it("runUpdateCheck reports failure and leaves the update unapplied when attestation rejects", async () => {
    const root = tempRoot();
    const logs: string[] = [];
    const verify = vi.fn(() => {
      throw new Error("update signature check failed: attestation rejected");
    });
    const result = await runUpdateCheck({
      installRoot: root,
      fetchImpl: updateFetch(),
      verifyAttestation: verify,
      log: (message) => logs.push(message),
    });
    expect(result).toBeNull();
    expect(verify).toHaveBeenCalledTimes(1);
    expect(logs.some((line) => line.includes("Update check failed"))).toBe(true);
    const statePath = join(root, "update-state.json");
    if (existsSync(statePath)) {
      const state = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
      expect(state.lastAppliedVersion).toBeUndefined();
    }
  });
});

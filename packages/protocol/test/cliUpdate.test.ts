// cmdUpdate exit-code semantics: the update command's stdout/stderr split
// and its four-way branch on (checkOnly, available, result presence).

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@codepilot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@codepilot/core")>();
  return {
    ...actual,
    runUpdateCheck: vi.fn(),
    killAllJobs: vi.fn(async () => undefined),
  };
});

import { runUpdateCheck } from "@codepilot/core";
import { cmdUpdate } from "../src/cli/update.js";

const updateMock = vi.mocked(runUpdateCheck);

const originalOut = process.stdout.write.bind(process.stdout);
const originalErr = process.stderr.write.bind(process.stderr);
let out: string[];
let err: string[];

function capture() {
  out = [];
  err = [];
  process.stdout.write = ((c: string | Uint8Array) => {
    out.push(String(c));
    return true;
  }) as never;
  process.stderr.write = ((c: string | Uint8Array) => {
    err.push(String(c));
    return true;
  }) as never;
}

afterEach(() => {
  process.stdout.write = originalOut;
  process.stderr.write = originalErr;
  updateMock.mockReset();
});

describe("cmdUpdate exit-code semantics", () => {
  it("skipped update check exits 1 with the reason on stderr", async () => {
    capture();
    updateMock.mockResolvedValue(null as never);
    expect(await cmdUpdate({})).toBe(1);
    expect(err.join("")).toContain("skipped");
  });

  it("check-only with no update prints up-to-date and exits 0", async () => {
    capture();
    updateMock.mockResolvedValue({
      available: false,
      current: "1.0.0",
      latest: "1.0.0",
    } as never);
    expect(await cmdUpdate({ check: true })).toBe(0);
    expect(out.join("")).toContain("up to date: 1.0.0");
  });

  it("check-only with an update prints the version arrow", async () => {
    capture();
    updateMock.mockResolvedValue({
      available: true,
      current: "1.0.0",
      latest: "1.1.0",
    } as never);
    expect(await cmdUpdate({ check: true })).toBe(0);
    expect(out.join("")).toContain("1.0.0 → 1.1.0");
  });

  it("non-check mode reports the current version", async () => {
    capture();
    updateMock.mockResolvedValue({
      available: true,
      current: "1.0.0",
      latest: "1.1.0",
    } as never);
    expect(await cmdUpdate({})).toBe(0);
    expect(out.join("")).toContain("current: 1.0.0");
  });
});

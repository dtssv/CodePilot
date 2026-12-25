import { describe, expect, it, vi, beforeEach } from "vitest";
import { withWriteLocks, __resetWriteLocksForTests } from "@codepilot/tools/writeLock.js";
import { acquireCrossProcessWriteLock } from "@codepilot/tools/writeLockCrossProcess.js";

vi.mock("@codepilot/tools/writeLockCrossProcess.js", () => ({
  acquireCrossProcessWriteLock: vi.fn(),
}));

const acquireMock = vi.mocked(acquireCrossProcessWriteLock);

beforeEach(() => {
  __resetWriteLocksForTests();
  acquireMock.mockReset();
});

describe("withWriteLocks cross-process rollback", () => {
  it("releases already-acquired locks in reverse order when a later acquire fails", async () => {
    const released: string[] = [];
    acquireMock
      .mockResolvedValueOnce(async () => {
        released.push("first");
      })
      .mockRejectedValueOnce(new Error("lock contention timeout"));

    await expect(
      withWriteLocks(["/tmp/lock2", "/tmp/lock1"], async () => "never reached"),
    ).rejects.toThrow(/lock contention timeout/);
    expect(released).toEqual(["first"]);
  });

  it("still releases when the rollback release itself fails", async () => {
    acquireMock
      .mockResolvedValueOnce(async () => {
        throw new Error("release broken");
      })
      .mockRejectedValueOnce(new Error("acquire broke"));

    await expect(
      withWriteLocks(["/tmp/lock1", "/tmp/lock2"], async () => "never"),
    ).rejects.toThrow(/acquire broke/);
  });
});

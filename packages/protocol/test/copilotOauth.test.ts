import { describe, it, expect, vi, beforeEach } from "vitest";

// The device-flow HTTP calls live in core; stub them so the protocol state
// machine is tested on its own.
const mocks = vi.hoisted(() => ({
  start: vi.fn(),
  poll: vi.fn(),
}));

vi.mock("@codepilot/core", () => ({
  GoalLoopDriver: class {
    record(): boolean {
      return true;
    }
    queue(): { accepted: true; running: boolean } {
      return { accepted: true, running: false };
    }
    maybeStart(): void {}
    discard(): void {}
    isActive(): boolean {
      return false;
    }
    hasPending(): boolean {
      return false;
    }
  },
  startCopilotDeviceFlow: mocks.start,
  pollCopilotDeviceFlow: mocks.poll,
  CopilotAuthError: class CopilotAuthError extends Error {
    readonly code: string;
    constructor(message: string, code: string) {
      super(message);
      this.name = "CopilotAuthError";
      this.code = code;
    }
  },
}));

import { CopilotAuthError } from "@codepilot/core";
import { cancelCopilotAuth, getCopilotAuthSnapshot, startCopilotAuth } from "../src/server/copilotOauth.js";

const CODE = {
  deviceCode: "device-secret",
  userCode: "ABCD-1234",
  verificationUri: "https://github.com/login/device",
  expiresIn: 900,
  interval: 5,
};

/** Poll the module snapshot until it reaches `state` (background poll runs on). */
async function waitForState(state: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (getCopilotAuthSnapshot().state === state) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`state never became ${state}: ${JSON.stringify(getCopilotAuthSnapshot())}`);
}

beforeEach(() => {
  cancelCopilotAuth();
  mocks.start.mockReset();
  mocks.poll.mockReset();
});

describe("startCopilotAuth", () => {
  it("returns the user code immediately and persists the token once polled", async () => {
    mocks.start.mockResolvedValue(CODE);
    let resolvePoll: (value: unknown) => void = () => {};
    mocks.poll.mockReturnValue(new Promise((resolve) => (resolvePoll = resolve)));
    const onToken = vi.fn(async () => {});

    const snapshot = await startCopilotAuth({ onToken });

    expect(snapshot).toEqual({
      state: "pending",
      userCode: "ABCD-1234",
      verificationUri: CODE.verificationUri,
      expiresIn: 900,
    });
    expect(onToken).not.toHaveBeenCalled();

    resolvePoll({ accessToken: "gho_test", tokenType: "bearer" });
    await waitForState("authorized");

    expect(onToken).toHaveBeenCalledWith("gho_test");
    // The finished flow drops the code so a stale UI cannot keep showing it.
    expect(getCopilotAuthSnapshot().userCode).toBeUndefined();
  });

  it("re-reports the live code instead of starting a second device flow", async () => {
    mocks.start.mockResolvedValue(CODE);
    mocks.poll.mockReturnValue(new Promise(() => {}));

    await startCopilotAuth({ onToken: vi.fn() });
    const again = await startCopilotAuth({ onToken: vi.fn() });

    expect(again.userCode).toBe("ABCD-1234");
    expect(mocks.start).toHaveBeenCalledTimes(1);
  });

  it("surfaces a device-code request failure as an error state", async () => {
    mocks.start.mockRejectedValue(new Error("GitHub is unreachable"));

    const snapshot = await startCopilotAuth({ onToken: vi.fn() });

    expect(snapshot).toEqual({
      state: "error",
      error: "GitHub is unreachable",
    });
    expect(mocks.poll).not.toHaveBeenCalled();
  });

  it("reports a non-cancel poll failure as an error state", async () => {
    mocks.start.mockResolvedValue(CODE);
    mocks.poll.mockRejectedValue(new CopilotAuthError("The GitHub device code expired", "expired_token"));

    await startCopilotAuth({ onToken: vi.fn() });
    await waitForState("error");

    expect(getCopilotAuthSnapshot().error).toBe("The GitHub device code expired");
  });

  it("reports a failed token persist so the UI does not claim success", async () => {
    mocks.start.mockResolvedValue(CODE);
    mocks.poll.mockResolvedValue({
      accessToken: "gho_test",
      tokenType: "bearer",
    });

    await startCopilotAuth({
      onToken: async () => {
        throw new Error("config is read-only");
      },
    });
    await waitForState("error");

    expect(getCopilotAuthSnapshot().error).toBe("config is read-only");
  });
});

describe("cancelCopilotAuth", () => {
  it("returns to idle and ignores the abort the poll then raises", async () => {
    mocks.start.mockResolvedValue(CODE);
    mocks.poll.mockImplementation(
      (_code: unknown, opts: { signal: AbortSignal }) =>
        new Promise((_, reject) => {
          opts.signal.addEventListener("abort", () => reject(new CopilotAuthError("Copilot authorization cancelled", "cancelled")), { once: true });
        }),
    );

    await startCopilotAuth({ onToken: vi.fn() });
    cancelCopilotAuth();

    expect(getCopilotAuthSnapshot()).toEqual({ state: "idle" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // A cancel must not resurface as an error banner.
    expect(getCopilotAuthSnapshot()).toEqual({ state: "idle" });
  });

  it("is a no-op when nothing is pending", () => {
    expect(cancelCopilotAuth()).toEqual({ state: "idle" });
  });
});

// Branch-matrix tests for extension update checks — fetch injected at the
// function seam, so no network and no machine state.

import { describe, it, expect } from "vitest";
import { checkExtensionUpdate, notifyExtensionUpdateIfAvailable, runCheckUpdatesCommand } from "../src/updates.js";
import { __infoChoiceQueue, __infoMessages, __openedExternals } from "./__mocks__/vscode.js";

function fetchWith(status: number, json: unknown): typeof fetch {
  return (async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => json,
  })) as unknown as typeof fetch;
}

describe("checkExtensionUpdate branch matrix", () => {
  it("a newer tag is available and normalized off its v prefix", async () => {
    const r = await checkExtensionUpdate("1.2.0", fetchWith(200, { tag_name: "v1.3.0" }));
    expect(r.available).toBe(true);
    expect(r.latest).toBe("1.3.0");
    expect(r.current).toBe("1.2.0");
  });

  it("equal and older tags are not available", async () => {
    const equal = await checkExtensionUpdate("1.3.0", fetchWith(200, { tag_name: "1.3.0" }));
    expect(equal.available).toBe(false);
    const older = await checkExtensionUpdate("1.3.0", fetchWith(200, { tag_name: "v1.2.9" }));
    expect(older.available).toBe(false);
  });

  it("missing tag_name yields null latest and unavailable", async () => {
    const r = await checkExtensionUpdate("1.0.0", fetchWith(200, {}));
    expect(r.latest).toBeNull();
    expect(r.available).toBe(false);
  });

  it("HTTP failure and network throw both fail soft to unavailable", async () => {
    const bad = await checkExtensionUpdate("1.0.0", fetchWith(404, {}));
    expect(bad.available).toBe(false);
    expect(bad.latest).toBeNull();
    const throwing = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const offline = await checkExtensionUpdate("1.0.0", throwing);
    expect(offline.available).toBe(false);
  });

  it("multi-digit segments compare numerically, not lexically", async () => {
    const r = await checkExtensionUpdate("1.9.0", fetchWith(200, { tag_name: "1.10.0" }));
    expect(r.available).toBe(true);
    const notNewer = await checkExtensionUpdate("1.10.0", fetchWith(200, { tag_name: "1.9.0" }));
    expect(notNewer.available).toBe(false);
  });

  it("unequal-length versions pad missing segments as zero", async () => {
    const r = await checkExtensionUpdate("1.2", fetchWith(200, { tag_name: "1.2.1" }));
    expect(r.available).toBe(true);
    const same = await checkExtensionUpdate("1.2.0", fetchWith(200, { tag_name: "1.2" }));
    expect(same.available).toBe(false);
  });
});

// Notify/command arms: the vscode surface is driven through the module mock —
// info messages and opened externals are recorded there, and the choice queue
// scripts the user's pick. fetch is injected deterministic: coverage of these
// branches must not drift with the test environment's network reachability.
describe("notify/command arms", () => {
  function fakeContext(version: string) {
    return { extension: { packageJSON: { version } } } as never;
  }

  function resetMock() {
    __infoMessages.length = 0;
    __infoChoiceQueue.length = 0;
    __openedExternals.length = 0;
  }

  it("notify stays silent when no update is available", async () => {
    resetMock();
    await notifyExtensionUpdateIfAvailable(fakeContext("1.3.0"), fetchWith(200, { tag_name: "v1.3.0" }));
    expect(__infoMessages.length).toBe(0);
    expect(__openedExternals.length).toBe(0);
  });

  it("notify dismissal opens nothing", async () => {
    resetMock();
    // Queue nothing: the prompt resolves to dismissal.
    await notifyExtensionUpdateIfAvailable(fakeContext("1.0.0"), fetchWith(200, { tag_name: "v9.9.9" }));
    expect(__infoMessages.length).toBe(1);
    expect(__openedExternals.length).toBe(0);
  });

  it("choosing Open Releases opens exactly the releases URL", async () => {
    resetMock();
    __infoChoiceQueue.push("Open Releases");
    await notifyExtensionUpdateIfAvailable(fakeContext("1.0.0"), fetchWith(200, { tag_name: "v9.9.9" }));
    expect(__openedExternals.length).toBe(1);
    expect(__openedExternals[0]!.fsPath).toBe("https://github.com/dtssv/CodePilot/releases");
  });

  it("command with an update available prompts once and opens nothing on dismissal", async () => {
    resetMock();
    await runCheckUpdatesCommand(fakeContext("1.0.0"), fetchWith(200, { tag_name: "v9.9.9" }));
    expect(__infoMessages.length).toBe(1);
    expect(__infoMessages[0]!.message).toContain("9.9.9");
    expect(__openedExternals.length).toBe(0);
  });

  it("command up to date surfaces the current version and offers no action", async () => {
    resetMock();
    await runCheckUpdatesCommand(fakeContext("1.3.0"), fetchWith(200, { tag_name: "v1.3.0" }));
    expect(__infoMessages.length).toBe(1);
    expect(__infoMessages[0]!.message).toContain("up to date");
    expect(__openedExternals.length).toBe(0);
  });

  it("command offline failure stays silent and opens nothing", async () => {
    resetMock();
    const throwing = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    await runCheckUpdatesCommand(fakeContext("1.0.0"), throwing);
    expect(__openedExternals.length).toBe(0);
  });
});

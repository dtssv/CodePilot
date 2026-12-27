import { createServer, type Server } from "node:net";
import { describe, expect, it } from "vitest";
import { discoverOrSpawnDaemon } from "../src/engineConnect.js";
import { identityMatches, readProcessIdentity, stopRecordedDaemon } from "../src/processIdentity.js";
import { clearServeInfo } from "../src/serveInfo.js";

describe("daemon process identity", () => {
  it("matches the current process and refuses a mismatched start stamp", () => {
    const live = readProcessIdentity(process.pid);
    expect(live).not.toBeNull();
    expect(
      identityMatches(
        {
          pid: process.pid,
          procStart: live!.started,
          executable: live!.executable,
        },
        live,
      ),
    ).toBe(true);
    expect(
      identityMatches(
        {
          pid: process.pid,
          procStart: "not-the-start",
          executable: live!.executable,
        },
        live,
      ),
    ).toBe(false);
    expect(() =>
      stopRecordedDaemon({
        pid: process.pid,
        procStart: "not-the-start",
        executable: live!.executable,
      }),
    ).toThrow(/does not match/);
  });

  it("reports an error when the daemon port is held by an unrelated listener", async () => {
    await clearServeInfo();
    const server: Server = await new Promise((resolve) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
      await expect(
        discoverOrSpawnDaemon({
          command: "node",
          args: ["serve", "--daemon", "--port", String(port)],
          waitMs: 400,
        }),
      ).rejects.toThrow(/not a discoverable CodePilot daemon/);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await clearServeInfo();
    }
  });
});

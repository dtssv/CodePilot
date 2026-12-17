// team_message thin-wrapper contract: session identity requirement, peer-bus
// failure propagation as tool errors, and the delivery confirmation shape.

import { describe, expect, it, vi } from "vitest";

vi.mock("@codepilot/subagent/teamPeerBus.js", () => ({
  sendPeerMessage: vi.fn(),
}));

import { sendPeerMessage } from "@codepilot/subagent/teamPeerBus.js";
import { teamMessageTool } from "@codepilot/subagent/team_message.js";

const sendMock = vi.mocked(sendPeerMessage);

describe("teamMessageTool", () => {
  it("missing session identity is an error, not a silent drop", async () => {
    const out = await teamMessageTool.execute({ to: "peer", text: "hi" }, { cwd: "/tmp" } as never);
    expect(out.isError).toBe(true);
    expect(out.content).toContain("no session identity");
  });

  it("peer-bus failure propagates as a tool error carrying the detail", async () => {
    sendMock.mockReturnValue({ ok: false, detail: "no such teammate" } as never);
    const out = await teamMessageTool.execute(
      { to: "ghost", text: "hi" },
      { cwd: "/tmp", sessionId: "sess_1" } as never,
    );
    expect(out.isError).toBe(true);
    expect(out.content).toContain("no such teammate");
  });

  it("successful delivery confirms the recipient", async () => {
    sendMock.mockReturnValue({ ok: true, to: "worker-2" } as never);
    const out = await teamMessageTool.execute(
      { to: "worker-2", text: "done" },
      { cwd: "/tmp", sessionId: "sess_1" } as never,
    );
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain("worker-2");
    expect(sendMock).toHaveBeenCalledWith("sess_1", "worker-2", "done");
  });
});

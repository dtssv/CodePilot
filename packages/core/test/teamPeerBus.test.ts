// Peer-to-peer team messaging: bus routing semantics and the runTeam
// registration lifecycle (members reachable mid-run, unreachable after).

import { describe, expect, it } from "vitest";

import { registerTeamPeer, sendPeerMessage, unregisterTeam, teamPeerNames } from "@codepilot/subagent/teamPeerBus.js";
import { taskTool, type SubagentRunSpec } from "@codepilot/subagent/task.js";

function mailbox() {
  return { items: [] as Array<{ source: "user" | "system"; text: string }> };
}

describe("teamPeerBus routing", () => {
  it("delivers a peer message into the target mailbox with sender attribution", () => {
    const a = mailbox();
    const b = mailbox();
    registerTeamPeer("t1", "alice", "sub_a", a);
    registerTeamPeer("t1", "bob", "sub_b", b);
    const r = sendPeerMessage("sub_a", "bob", "do not touch src/auth — mine");
    expect(r).toEqual({ ok: true, from: "alice", to: "bob" });
    expect(b.items).toEqual([{ source: "user", text: "[teammate alice] do not touch src/auth — mine" }]);
    expect(a.items).toEqual([]);
    unregisterTeam("t1");
  });

  it("rejects senders that are not live team members", () => {
    const r = sendPeerMessage("sub_nobody", "bob", "hi");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("not-a-team-member");
  });

  it("rejects unknown peers and names the roster", () => {
    const a = mailbox();
    registerTeamPeer("t2", "alice", "sub_a2", a);
    const r = sendPeerMessage("sub_a2", "mallory", "hi");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe("unknown-peer");
      expect(r.detail).toMatch(/alice/);
    }
    unregisterTeam("t2");
  });

  it("isolates teams: same-named members in different teams do not cross", () => {
    const a = mailbox();
    const intruder = mailbox();
    registerTeamPeer("t3", "alice", "sub_a3", a);
    registerTeamPeer("t4", "bob", "sub_b4", intruder);
    const r = sendPeerMessage("sub_a3", "bob", "hi");
    expect(r.ok).toBe(false);
    expect(intruder.items).toEqual([]);
    unregisterTeam("t3");
    unregisterTeam("t4");
  });

  it("unregisters the whole team: post-teardown sends fail honestly", () => {
    const a = mailbox();
    const b = mailbox();
    registerTeamPeer("t5", "alice", "sub_a5", a);
    registerTeamPeer("t5", "bob", "sub_b5", b);
    unregisterTeam("t5");
    expect(sendPeerMessage("sub_a5", "bob", "hi").ok).toBe(false);
    expect(teamPeerNames("t5")).toEqual([]);
  });
});

describe("runTeam peer registration lifecycle", () => {
  it("members can message peers mid-run; registration is dropped after the team", async () => {
    const specs: SubagentRunSpec[] = [];
    let delivered = false;
    let selfId = "";
    const runner = {
      async run(spec: SubagentRunSpec) {
        specs.push(spec);
        // The first member messages the second — both are registered before
        // their runs start (registration precedes runner.run in the fan-out).
        if (spec.objective.includes("sender")) {
          selfId = spec.ownerId ?? "";
          // wait one tick so the parallel peer registration lands
          await new Promise((r) => setTimeout(r, 10));
          const peer = specs.find((s) => s !== spec && s.ownerId);
          if (peer) {
            // peer names come from the team spec: worker "receiver"
            const r = sendPeerMessage(spec.ownerId ?? "", "receiver", "ping");
            delivered = r.ok;
          }
        }
        return { conclusion: "done", steps: 1, ok: true };
      },
    };
    taskTool.runner = runner as never;
    taskTool._sem = undefined;
    const r = await taskTool.execute(
      {
        objective: "g",
        team: [
          { role: "worker", name: "sender", objective: "sender work" },
          { role: "worker", name: "receiver", objective: "receiver work" },
        ],
      } as never,
      { cwd: "/tmp", subagentDepth: 0 } as never,
    );
    expect(r.isError).toBeFalsy();
    expect(delivered).toBe(true);
    // After the team finishes the sender is no longer a live member.
    expect(sendPeerMessage(selfId, "receiver", "late").ok).toBe(false);
  });

  it("member objectives carry the teammate roster", async () => {
    const specs: SubagentRunSpec[] = [];
    const runner = {
      async run(spec: SubagentRunSpec) {
        specs.push(spec);
        return { conclusion: "done", steps: 1, ok: true };
      },
    };
    taskTool.runner = runner as never;
    taskTool._sem = undefined;
    await taskTool.execute(
      {
        objective: "g",
        team: [
          { role: "worker", name: "alice", objective: "work a" },
          { role: "worker", name: "bob", objective: "work b" },
        ],
      } as never,
      { cwd: "/tmp", subagentDepth: 0 } as never,
    );
    const aliceSpec = specs.find((s) => s.objective.includes("work a"));
    expect(aliceSpec?.objective).toMatch(/Teammates: bob/);
    expect(aliceSpec?.objective).toMatch(/team_message/);
  });
});

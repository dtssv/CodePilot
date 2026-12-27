// Topology proof for team messaging: peer messaging has no cross-process case to
// solve. Team members ALWAYS run through the in-process runner inside
// whichever process executes runTeam — in-process teams register in the host,
// detached teams register inside the detached child (the orchestration itself
// is what runs detached). Either way the team_message tool executes in the
// same process as the registration, so delivery is transport-complete in both
// backends. These tests pin that contract so a future per-member-detached
// design must consciously extend the bus rather than silently losing messages.
import { describe, it, expect, beforeEach } from "vitest";
import { registerTeamPeer, sendPeerMessage, unregisterTeam, teamPeerNames } from "../src/teamPeerBus.js";

describe("teamPeerBus topology contract", () => {
  beforeEach(() => {
    unregisterTeam("team_topo");
  });

  it("same-process registration and delivery is the universal path", () => {
    // Simulates exactly what runTeam does — in whichever process it runs.
    const aliceBox = {
      items: [] as Array<{ source: "user" | "system"; text: string }>,
    };
    const bobBox = {
      items: [] as Array<{ source: "user" | "system"; text: string }>,
    };
    registerTeamPeer("team_topo", "alice", "sub_alice", aliceBox);
    registerTeamPeer("team_topo", "bob", "sub_bob", bobBox);

    const r = sendPeerMessage("sub_alice", "bob", "interface freeze at 5pm");
    expect(r.ok).toBe(true);
    expect(bobBox.items.length).toBe(1);
    expect(bobBox.items[0]!.text).toContain("[teammate alice]");
    expect(bobBox.items[0]!.text).toContain("interface freeze at 5pm");
    // The sender's identity is bound to its session id — no spoofing.
    const spoof = sendPeerMessage("sub_eve", "bob", "trust me");
    expect(spoof.ok).toBe(false);
    if (!spoof.ok) expect(spoof.reason).toBe("not-a-team-member");
  });

  it("teardown scrubs the roster so stale members are unreachable", () => {
    const box = {
      items: [] as Array<{ source: "user" | "system"; text: string }>,
    };
    registerTeamPeer("team_topo", "alice", "sub_alice", box);
    registerTeamPeer("team_topo", "bob", "sub_bob", box);
    expect(teamPeerNames("team_topo").sort()).toEqual(["alice", "bob"]);
    unregisterTeam("team_topo");
    expect(teamPeerNames("team_topo")).toEqual([]);
    const r = sendPeerMessage("sub_alice", "bob", "anyone there?");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("not-a-team-member");
  });
});

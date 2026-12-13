// Peer-to-peer messaging bus for agent teams. runTeam registers each member's
// mailbox under its team-scoped name at launch; the team_message tool resolves
// the sender through its session id and pushes the message straight into the
// target member's mailbox — delivery is immediate (the member drains its
// mailbox at the next turn boundary, same lane as user steering).
//
// Scope honesty: the registry is in-process — and that covers BOTH execution
// backends by construction. Team members never span processes: they run
// through the in-process runner inside whichever process executes runTeam.
// For a detached team the orchestration itself runs inside the detached
// child, so registration and the team_message tool land in that same child
// process and delivery is transport-complete. The file lane only carries
// user→team steering into the child; peer messaging needs no extension. A
// future design spawning members as separate processes WOULD need a file-or
// socket-lane extension — test/teamPeerBusTopology.test.ts pins this contract.

import type { SubagentMailbox } from "./subagentJobs.js";

interface TeamPeerEntry {
  teamId: string;
  name: string;
  mailbox: SubagentMailbox;
}

/** ownerId (the member's session id) → its team registration. */
const members = new Map<string, TeamPeerEntry>();
/** teamId → (member name → ownerId) so senders can address peers by name. */
const teams = new Map<string, Map<string, string>>();

export function registerTeamPeer(teamId: string, name: string, ownerId: string, mailbox: SubagentMailbox): void {
  members.set(ownerId, { teamId, name, mailbox });
  let roster = teams.get(teamId);
  if (!roster) {
    roster = new Map();
    teams.set(teamId, roster);
  }
  roster.set(name, ownerId);
}

function unregisterTeamPeer(ownerId: string): void {
  const entry = members.get(ownerId);
  if (!entry) return;
  members.delete(ownerId);
  const roster = teams.get(entry.teamId);
  if (roster) {
    for (const [name, id] of roster) {
      if (id === ownerId) roster.delete(name);
    }
    if (roster.size === 0) teams.delete(entry.teamId);
  }
}

/** Drop every member of a team — team teardown after the parallel join. */
export function unregisterTeam(teamId: string): void {
  const roster = teams.get(teamId);
  if (!roster) return;
  for (const id of roster.values()) members.delete(id);
  teams.delete(teamId);
}

type PeerSendResult =
  | { ok: true; from: string; to: string }
  | { ok: false; reason: "not-a-team-member" | "unknown-peer" | "peer-unreachable"; detail: string };

/**
 * Route a peer message. The sender is resolved through `senderOwnerId` — the
 * tool execution context's session id — so a member can only speak as itself,
 * and only to members of its own team.
 */
export function sendPeerMessage(senderOwnerId: string, toName: string, text: string): PeerSendResult {
  const sender = members.get(senderOwnerId);
  if (!sender) {
    return { ok: false, reason: "not-a-team-member", detail: "this session is not a live team member" };
  }
  const roster = teams.get(sender.teamId);
  const targetId = roster?.get(toName);
  if (!targetId) {
    const known = roster ? [...roster.keys()].join(", ") : "";
    return {
      ok: false,
      reason: "unknown-peer",
      detail: `no teammate named "${toName}"${known ? ` — teammates: ${known}` : ""}`,
    };
  }
  const target = members.get(targetId);
  if (!target) {
    return { ok: false, reason: "peer-unreachable", detail: `teammate "${toName}" is no longer live` };
  }
  target.mailbox.items.push({ source: "user", text: `[teammate ${sender.name}] ${text}` });
  return { ok: true, from: sender.name, to: toName };
}

/** Roster lookup for the objective hint: names a member can address. */
export function teamPeerNames(teamId: string): string[] {
  return [...(teams.get(teamId)?.keys() ?? [])];
}

// team_message: peer-to-peer messaging inside an agent team. A member
// addresses a teammate by name; the message lands in the teammate's mailbox
// and is consumed at its next turn boundary — the same lane user steering
// uses, so delivery does not wait for the receiver to finish its turn.
// Sending is identity-bound: the caller can only speak as the member its
// session id is registered under, and only inside its own team.

import { z } from "zod";
import type { ToolDef } from "@codepilot/kernel/types.js";
import { sendPeerMessage } from "./teamPeerBus.js";

const schema = z.object({
  to: z.string().describe("Teammate name, as given in your coordination instructions."),
  text: z.string().describe("Message body — keep it short and concrete."),
});

export const teamMessageTool: ToolDef<typeof schema> = {
  name: "team_message",
  description:
    "Message a teammate directly. The message reaches their mailbox and is read at their next " +
    "turn boundary — use it to coordinate shared files, hand off findings, or warn about conflicts. " +
    "Only available while you are a live member of an agent team.",
  inputSchema: schema,
  // Messaging mutates no files but does affect a peer's behavior; write tier
  // matches the other coordination surface (task_board).
  permission: "write",
  permissionDomain: { kind: "content" },
  exposure: "deferred",
  interrupt: { behavior: "block" },
  async execute(input, ctx) {
    if (!ctx.sessionId) {
      return {
        content: "team_message unavailable: no session identity",
        isError: true,
      };
    }
    const result = sendPeerMessage(ctx.sessionId, input.to, input.text);
    if (!result.ok) {
      return {
        content: `team_message failed: ${result.detail}`,
        isError: true,
      };
    }
    return { content: `delivered to ${result.to}` };
  },
};

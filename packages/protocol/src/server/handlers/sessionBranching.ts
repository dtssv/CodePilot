/**
 * Session branching handlers: fork/branch/branchTree. Split from handlers/session.ts.
 */

import { summarizeBranchEvent, type BranchNodeSummary } from "@codepilot/core";
import { ErrorCode, RpcError } from "../../rpc.js";
import { assertInitialized, type ServerContext } from "../context.js";
import { registerSession } from "../liveSessions.js";
import { type SessionBranchParams, type SessionBranchTreeParams, type SessionForkParams } from "../wireTypes.js";
import { liveSessionOrThrow } from "./sessionHandlerShared.js";

/** Serializable branch-node summaries for the in-session tree navigator.
 * Summarized server-side so the wire never carries full event payloads. */
export async function handleSessionBranchNodes(
  ctx: ServerContext,
  params: { sessionId: string },
): Promise<{ nodes: BranchNodeSummary[]; leafId?: string | undefined }> {
  const session = liveSessionOrThrow(ctx, params.sessionId);
  if (typeof session.history.getBranchTree !== "function") {
    throw new RpcError(ErrorCode.InvalidRequest, "branch navigation not supported");
  }
  const tree = await session.history.getBranchTree();
  const nodes = [];
  for (const node of tree.nodes.values()) {
    nodes.push(summarizeBranchEvent(node.event, node.id, node.parentId, node.index, node.label));
  }
  const leafId = typeof session.history.getLeafNodeId === "function" ? session.history.getLeafNodeId() : undefined;
  return leafId === undefined ? { nodes } : { nodes, leafId };
}

/** Move the conversation leaf to an earlier node — the next prompt continues
 * a new branch off it while the append-only log keeps every turn. */
export async function handleSessionBranchFrom(ctx: ServerContext, params: { sessionId: string; nodeId: string }): Promise<{ ok: true }> {
  const session = liveSessionOrThrow(ctx, params.sessionId);
  if (typeof session.history.branchFrom !== "function") {
    throw new RpcError(ErrorCode.InvalidRequest, "branch navigation not supported");
  }
  await session.history.branchFrom(params.nodeId);
  return { ok: true };
}

/** User-message fork points for the /fork picker: wire carries only indexes
 * and short text previews, never full event payloads. The index is the
 * exclusive cutoff `session/fork` consumes — picking a message forks the
 * session up to before it. */
export function handleSessionForkPoints(
  ctx: ServerContext,
  params: { sessionId: string },
): { points: Array<{ index: number; text: string; id?: string | undefined }> } {
  const session = liveSessionOrThrow(ctx, params.sessionId);
  const events = session.history.getEvents();
  const points: Array<{ index: number; text: string }> = [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.type !== "message" || (e as { role?: string | undefined }).role !== "user") continue;
    const content = (e as { content?: unknown | undefined }).content;
    if (!Array.isArray(content)) continue;
    const text = content
      .filter((c): c is { type: "text"; text: string } => (c as { type?: string | undefined }).type === "text")
      .map((c) => c.text)
      .join("\n")
      .trim();
    if (!text) continue;
    const id = (e as { id?: string | undefined }).id;
    points.push({
      index: i,
      text: text.slice(0, 120),
      ...(id !== undefined ? { id } : {}),
    });
  }
  return { points };
}

export async function handleSessionFork(ctx: ServerContext, params: SessionForkParams): Promise<{ sessionId: string }> {
  assertInitialized(ctx);
  const session = ctx.sessions.get(params.sessionId);
  if (!session) {
    throw new RpcError(ErrorCode.SessionNotFound, `session not found: ${params.sessionId}`);
  }
  const forked = await session.history.fork(params.atEventIndex);
  return registerSession(ctx, forked as import("@codepilot/core").Session);
}

/** Move the in-file branch leaf. New events become children of `nodeId`. */
export async function handleSessionBranch(ctx: ServerContext, params: SessionBranchParams): Promise<{ leaf?: string | undefined }> {
  assertInitialized(ctx);
  const session = ctx.sessions.get(params.sessionId);
  if (!session) {
    throw new RpcError(ErrorCode.SessionNotFound, `session not found: ${params.sessionId}`);
  }
  await session.history.branchFrom(params.nodeId);
  return { leaf: session.history.getLeafNodeId() };
}

/** In-file branch graph: node ids, parents and the current leaf. */
export async function handleSessionBranchTree(
  ctx: ServerContext,
  params: SessionBranchTreeParams,
): Promise<{
  leaf?: string | undefined;
  nodes: Array<{
    id: string;
    parentId?: string | undefined;
    index: number;
    type: string;
    label: string;
    current: boolean;
  }>;
}> {
  assertInitialized(ctx);
  const session = ctx.sessions.get(params.sessionId);
  if (!session) {
    throw new RpcError(ErrorCode.SessionNotFound, `session not found: ${params.sessionId}`);
  }
  const tree = await session.history.getBranchTree();
  const leaf = session.history.getLeafNodeId();
  return {
    leaf,
    nodes: tree.order.map((id) => {
      const node = tree.nodes.get(id)!;
      const event = node.event;
      let label: string = event.type;
      if (event.type === "message") {
        const text = event.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join(" ");
        label = `${event.role}: ${text.slice(0, 100)}`;
      } else if (event.type === "tool_call") {
        label = `tool_call: ${event.name}`;
      }
      return {
        id,
        ...(node.parentId ? { parentId: node.parentId } : {}),
        index: node.index,
        type: event.type,
        label,
        current: id === leaf,
      };
    }),
  };
}

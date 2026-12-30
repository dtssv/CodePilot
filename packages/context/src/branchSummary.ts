// Branch summarization for tree navigation. When the leaf moves to another
// point in the session tree, the abandoned span (old leaf back to the common
// ancestor) is summarized by the small model and persisted as a
// `branch_summary` event at the destination, so returning there keeps the
// context of what was explored on the abandoned branch instead of losing it.

import { auxiliaryUsageEvent, type Event } from "@codepilot/contracts/events.js";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";
import type { UsageInfo } from "@codepilot/contracts/blocks.js";
import { branchPathIds, buildBranchPath } from "@codepilot/session-store/treePath.js";

/** Events that carry conversation content worth summarizing. Tool traffic is
 * skipped: the assistant message's tool_use blocks already name the action,
 * and replaying full outputs would blow the summarization budget. */
function eventText(e: Event): string | undefined {
  if (e.type === "message") {
    const parts: string[] = [];
    for (const b of e.content) {
      if (b.type === "text") parts.push(b.text);
      else if (b.type === "tool_use") {
        parts.push(`[tool: ${b.name}] ${summarizeInput(b.name, b.input)}`);
      }
    }
    const text = parts.join("\n").trim();
    if (!text) return undefined;
    return `${e.role === "user" ? "User" : "Assistant"}: ${text}`;
  }
  if (e.type === "compaction") return `[Earlier conversation summary]\n${e.summary}`;
  if (e.type === "branch_summary") return `[Nested branch exploration]\n${e.summary}`;
  return undefined;
}

/** Keep tool inputs terse in the serialized transcript: paths and commands
 * matter for the summary; large file bodies do not. */
function summarizeInput(name: string, input: unknown): string {
  if (input === null || typeof input !== "object") return "";
  const rec = input as Record<string, unknown>;
  const pick = (key: string): string => (typeof rec[key] === "string" ? String(rec[key]).slice(0, 200) : "");
  switch (name) {
    case "read_file":
    case "write_file":
    case "edit_file":
      return pick("path");
    case "bash":
      return pick("command");
    case "grep":
    case "glob":
      return `${pick("pattern")} ${pick("path")}`.trim();
    default:
      return "";
  }
}

/** Collect the events being abandoned when navigating from `oldLeafId` to
 * `newLeafId`: the span from the old leaf back to the deepest common ancestor
 * (exclusive), in chronological order. Empty when there is nothing to lose —
 * same-position moves, forward-only moves, or a missing old leaf. */
export function collectBranchEvents(events: readonly Event[], oldLeafId: string | undefined, newLeafId: string | undefined): Event[] {
  if (!oldLeafId || oldLeafId === newLeafId) return [];
  const oldPath = branchPathIds(events, oldLeafId);
  const oldSet = new Set(oldPath);
  const newPath = newLeafId ? branchPathIds(events, newLeafId) : [];
  let ancestor: string | undefined;
  for (let i = newPath.length - 1; i >= 0; i--) {
    if (oldSet.has(newPath[i]!)) {
      ancestor = newPath[i];
      break;
    }
  }
  const byNode = new Map<string, Event>();
  for (const e of events) {
    if (typeof e.nodeId === "string") byNode.set(e.nodeId, e);
  }
  const out: Event[] = [];
  let cur: string | undefined = oldLeafId;
  while (cur && cur !== ancestor) {
    const ev = byNode.get(cur);
    if (!ev) break;
    out.push(ev);
    cur = typeof ev.treeParent === "string" ? ev.treeParent : undefined;
  }
  out.reverse();
  return out;
}

interface BranchPreparation {
  /** Serialized transcript lines, oldest first. */
  transcript: string;
  readFiles: string[];
  modifiedFiles: string[];
  totalTokens: number;
}

const READ_TOOLS = new Set(["read_file", "grep", "glob", "session_read"]);
const WRITE_TOOLS = new Set(["write_file", "edit_file"]);

/** Walk newest-first, adding serialized entries until the token budget.
 * Summary entries (compaction/nested branch summaries) squeeze in while under
 * 90% of budget — they compress more than they cost. File operations are
 * extracted from ALL entries regardless of budget fit so the file ledger is
 * cumulative, including nested summaries' recorded lists. */
export function prepareBranchEvents(events: readonly Event[], tokenBudget: number): BranchPreparation {
  const read = new Set<string>();
  const modified = new Set<string>();
  for (const e of events) {
    if (e.type === "message" && e.role === "assistant") {
      for (const b of e.content) {
        if (b.type !== "tool_use") continue;
        const path = inputPath(b.input);
        if (!path) continue;
        if (READ_TOOLS.has(b.name)) read.add(path);
        if (WRITE_TOOLS.has(b.name)) modified.add(path);
      }
    }
    if (e.type === "branch_summary") {
      for (const f of e.readFiles ?? []) read.add(f);
      for (const f of e.modifiedFiles ?? []) modified.add(f);
    }
  }
  const lines: string[] = [];
  let totalTokens = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    const text = eventText(e);
    if (!text) continue;
    const tokens = Math.ceil(text.length / 4);
    if (tokenBudget > 0 && totalTokens + tokens > tokenBudget) {
      const isSummary = e.type === "compaction" || e.type === "branch_summary";
      if (isSummary && totalTokens < tokenBudget * 0.9) {
        lines.unshift(text);
        totalTokens += tokens;
      }
      break;
    }
    lines.unshift(text);
    totalTokens += tokens;
  }
  return {
    transcript: lines.join("\n\n"),
    readFiles: [...read].sort(),
    modifiedFiles: [...modified].sort(),
    totalTokens,
  };
}

function inputPath(input: unknown): string | undefined {
  if (input === null || typeof input !== "object") return undefined;
  const p = (input as Record<string, unknown>).path;
  return typeof p === "string" ? p : undefined;
}

export const BRANCH_SUMMARY_PREAMBLE = "The user explored a different conversation branch before returning here.\nSummary of that exploration:\n\n";

const BRANCH_SUMMARY_PROMPT = `Create a structured summary of this conversation branch for context when returning later. Write in the user's language (the dominant language of the conversation).

Use this EXACT format:

## Goal
[What was the user trying to accomplish in this branch?]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Work that was started but not finished]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [What should happen next to continue this work]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const SUMMARIZATION_SYSTEM =
  "You are a summarizer. Output only the requested structured summary. Never continue the conversation, never call tools, never add commentary outside the requested format.";

interface BranchSummaryResult {
  summary: string;
  readFiles: string[];
  modifiedFiles: string[];
}

/** Generate the structured branch summary with the small model. The
 * transcript is serialized as plain text inside <conversation> tags so the
 * model treats it as material to compress, never as a dialogue to continue.
 * `reserveTokens` guards the response + prompt overhead against the model's
 * context window. Throws on provider error — the caller treats summarization
 * as best-effort around navigation. */
export async function generateBranchSummary(
  provider: ChatProvider,
  prep: BranchPreparation,
  opts: {
    model?: string | undefined;
    maxTokens?: number | undefined;
    signal?: AbortSignal | undefined;
    onUsage?: ((usage: UsageInfo, model?: string) => void) | undefined;
  } = {},
): Promise<BranchSummaryResult> {
  const promptText = `<conversation>\n${prep.transcript}\n</conversation>\n\n${BRANCH_SUMMARY_PROMPT}`;
  const collected: string[] = [];
  const targetModel = opts.model ?? provider.smallModel;
  let latestUsage: UsageInfo | undefined;
  try {
    for await (const ev of provider.stream({
      model: targetModel,
      messages: [{ role: "user", content: [{ type: "text", text: promptText }] }],
      systemPrompt: SUMMARIZATION_SYSTEM,
      maxTokens: opts.maxTokens ?? 2048,
      signal: opts.signal,
      auxiliary: true,
    })) {
      if (ev.kind === "text_delta") collected.push(ev.text);
      else if (ev.kind === "usage") latestUsage = ev.usage;
      if (ev.kind === "error") throw new Error(ev.message);
    }
  } finally {
    if (latestUsage && opts.onUsage) opts.onUsage(latestUsage, targetModel);
  }
  let summary = collected.join("").trim();
  if (!summary) throw new Error("branch summarization returned empty text");
  summary = BRANCH_SUMMARY_PREAMBLE + summary;
  if (prep.readFiles.length > 0 || prep.modifiedFiles.length > 0) {
    summary += "\n\n## Files";
    if (prep.readFiles.length > 0) summary += `\nRead: ${prep.readFiles.join(", ")}`;
    if (prep.modifiedFiles.length > 0) summary += `\nModified: ${prep.modifiedFiles.join(", ")}`;
  }
  return {
    summary,
    readFiles: prep.readFiles,
    modifiedFiles: prep.modifiedFiles,
  };
}

/** Token budget for the serialized transcript: the small model's context
 * window minus reserve for prompt scaffold and the response itself. */
function branchTokenBudget(contextWindow: number | undefined, reserve = 16384): number {
  return Math.max(4096, (contextWindow ?? 128000) - reserve);
}

// ---------------------------------------------------------------------------
// Navigation orchestration
// ---------------------------------------------------------------------------

import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import { prepareCall } from "@codepilot/providers/sessionProviders.js";

/** Build the `branch_summary` event for a leaf move, or null when there is
 * nothing worth summarizing / no way to summarize. Provider failure throws —
 * the navigation caller catches and proceeds, since losing a summary must
 * never block the user's move. */
export async function buildBranchSummaryEventForNavigation(
  events: readonly Event[],
  oldLeafId: string | undefined,
  newLeafId: string,
  config: CodepilotConfig,
  opts: {
    signal?: AbortSignal | undefined;
    providerOverride?: ChatProvider | undefined;
    onUsage?: ((usage: UsageInfo, model?: string) => void) | undefined;
  } = {},
): Promise<Extract<Event, { type: "branch_summary" }> | null> {
  if (!oldLeafId || oldLeafId === newLeafId) return null;
  const collected = collectBranchEvents(events, oldLeafId, newLeafId);
  if (collected.length === 0) return null;
  const provider = opts.providerOverride ?? prepareCall(config, "small").adapter;
  const prep = prepareBranchEvents(collected, branchTokenBudget(undefined));
  if (!prep.transcript) return null;
  const result = await generateBranchSummary(provider, prep, {
    model: config.smallModel,
    signal: opts.signal,
    ...(opts.onUsage ? { onUsage: opts.onUsage } : {}),
  });
  return {
    type: "branch_summary",
    summary: result.summary,
    fromNodeId: oldLeafId,
    readFiles: result.readFiles,
    modifiedFiles: result.modifiedFiles,
  } as Extract<Event, { type: "branch_summary" }>;
}

// ---------------------------------------------------------------------------
// branchFrom implementation (session delegates here; capability-owned wiring)
// ---------------------------------------------------------------------------

import { linkIdForEvent } from "@codepilot/session-store/eventMeta.js";

export interface BranchNavHost {
  lifecycle: { reloadFromDisk(): Promise<void> };
  history: {
    getBranchTree(): Promise<import("@codepilot/session-store/treePath.js").BranchTree>;
  };
  readOnly: boolean;
  id: string;
  config: CodepilotConfig;
  persisted: readonly Event[];
  allPersisted: readonly Event[];
  treeLeafNodeId: string | undefined;
  lastPersistedLinkId: string | undefined;
  setLastPersistedLinkId(value: string | undefined): void;
  providerOverride?: ChatProvider | undefined;
  persistEvent(e: Event): Promise<void>;
  /** Live event stream hook; present on real sessions, optional in narrow tests. */
  notify?(e: Event): void;
}

function linkParentAtNode(events: readonly Event[], nodeId: string): string | undefined {
  const path = buildBranchPath(events, nodeId);
  for (let i = path.length - 1; i >= 0; i--) {
    const link = linkIdForEvent(path[i]!);
    if (link) return link;
  }
  return undefined;
}

/** Move the leaf to an existing tree node by appending a branch fact at that
 * node. Navigation best-effort-summarizes the abandoned span: the summary
 * persists behind the branch fact so the branch being entered keeps what was
 * explored where the user left. */
export async function branchFromImpl(host: BranchNavHost, nodeId: string): Promise<void> {
  if (host.readOnly) throw new Error("cannot branch a read-only session");
  const tree = await host.history.getBranchTree();
  if (!tree.nodes.has(nodeId)) {
    throw new Error(`branch node not found: ${nodeId}`);
  }
  const oldLeaf = host.treeLeafNodeId;
  if (oldLeaf === nodeId) return;
  // Capture the full log BEFORE the move: reload rebuilds the working set as
  // the destination path alone, dropping the abandoned span.
  const fullLog = (host.allPersisted.length > 0 ? host.allPersisted : host.persisted).slice();
  const marker = {
    type: "branch",
    ...(oldLeaf ? { fromNodeId: oldLeaf } : {}),
    toNodeId: nodeId,
    treeParent: nodeId,
  } as Event;
  const previousLink = host.lastPersistedLinkId;
  host.setLastPersistedLinkId(linkParentAtNode(fullLog, nodeId));
  try {
    await host.persistEvent(marker);
  } catch (err) {
    host.setLastPersistedLinkId(previousLink);
    throw err;
  }
  await host.lifecycle.reloadFromDisk();
  try {
    const bs = await buildBranchSummaryEventForNavigation(fullLog, oldLeaf, nodeId, host.config, {
      providerOverride: host.providerOverride,
      onUsage: (usage, model) => {
        const usageEvent = auxiliaryUsageEvent("branch-summary", usage, model) as Event;
        void host.persistEvent(usageEvent).catch(() => undefined);
        host.notify?.(usageEvent);
      },
    });
    if (bs) await host.persistEvent(bs);
  } catch {} // best-effort: summarization failure must never block navigation.
}

// Provider message construction for the agent loop: transcript-to-provider
// message conversion (folding, compaction, block mapping). `runAgent` calls
// `buildProviderMessages` once per turn.

import type {
  ChatProvider,
  ProviderMessage,
  ProviderMessageContent,
  ProviderToolDef,
  StreamChatOptions,
  StreamEvent,
} from "@codepilot/contracts/chatProvider.js";
import { ToolRegistry, type ToolDef } from "@codepilot/toolkernel/types.js";
import { browserDirectWireText, userBashWireText } from "@codepilot/context/geometry.js";
import { projectContextEdits } from "@codepilot/context/contextTransform.js";
import type {
  AgentDeps,
} from "@codepilot/agentkernel/types.js";
import type { ImageAttachment } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import { formatUploadNote } from "@codepilot/contracts/uploadNote.js";
import {
  estimateEventTokens,
  foldToolResults,
  formatCompactionActiveWork,
  trimEventsToBudget,
} from "@codepilot/context/compaction.js";
import { estimateTokens } from "@codepilot/context/tokens.js";
import { lookupModelReasoning, wireForEntry } from "@codepilot/providers/modelReasoning.js";
// ---------------------------------------------------------------------------
// Transcript → provider messages
// ---------------------------------------------------------------------------

/**
 * Build the provider message list for a turn: history (persisted transcript)
 * + newEvents (current run). Soft-folds old tool_results toward
 * `contextBudget`, then hard-trims to `hardBudget`. Operates on a COPY.
 */
export function buildProviderMessages(
  history: readonly Event[],
  newEvents: readonly Event[],
  userText: string,
  images?: ImageAttachment[],
  opts: {
    /** Soft fold target (default aggressiveness for long runs). */
    contextBudget?: number;
    /** Hard ceiling — must not send more than this many event tokens. */
    hardBudget?: number;
 /** Rolling tool-output window: fold old tool_results down to this many
 * before any budget pressure. */
    maxUnfoldedToolResults?: number;
 /** Freeze map so a folded toolCallId keeps the same stub across turns. */
    stubMemo?: Map<string, string>;
 /** Invoked when micro-compaction folds ≥1 tool_result (observability). */
    onFolded?: (foldedCount: number) => void;
 /** Drop every inline image from the send view. Used by the payload-too-large
  * recovery path (images are the usual byte-size cause and can't be token-compacted). */
    dropImages?: boolean;
 /** Drop every signed reasoning block from the send view. Signatures bind to
  * the exact request prefix they were minted under — once the tool list,
  * system prompt, or earlier history shifts mid-session (compaction, live
  * reload) the replay is a guaranteed 400. The strip-and-retry recovery uses
  * this after the server names the failure. */
    dropReasoning?: boolean;
  } = {},
): ProviderMessage[] {
  const all = [...history, ...newEvents];
  const { events: folded, foldedCount } = foldForBudget(
    all,
    opts.contextBudget,
    opts.hardBudget,
    opts.maxUnfoldedToolResults,
    opts.stubMemo,
  );
  if (foldedCount > 0) {
    try {
      opts.onFolded?.(foldedCount);
    } catch {
 /* never let a listener throw */
    }
  }
 // The run's own user message is the first user message it produced; the
 // prompt's images ride on it (they are not part of the persisted event).
  const runUser = newEvents.find(
    (e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.role === "user",
  );
  const sendEvents = folded.map((e) =>
    stripEventImages(opts.dropReasoning ? stripEventReasoning(e) : e, opts.dropImages === true),
  );
  return compactTranscriptToProviderMessages(
    sendEvents,
    userText,
    opts.dropImages ? undefined : images,
    runUser?.id,
  );
}

/** Return a copy of `e` with any inline images removed (the image block on a
 * message/tool_result). Non-image events pass through unchanged. */
function stripEventImages(e: Event, drop: boolean): Event {
  if (drop && (e.type === "message" || e.type === "tool_result") && "images" in e && e.images) {
    const { images: _drop, ...rest } = e;
    return rest as Event;
  }
  return e;
}

/** Return a copy of `e` with every reasoning content block removed. Reasoning
 * stays in the persisted transcript — this rewrites only the send view, and
 * only on the recovery attempt after signature validation fails. */
function stripEventReasoning(e: Event): Event {
  if (e.type === "message" && Array.isArray(e.content)) {
    if (!e.content.some((b) => b.type === "reasoning")) return e;
    return { ...e, content: e.content.filter((b) => b.type !== "reasoning") } as Event;
  }
  return e;
}

/**
 * Optional mid-history fold (soft budget / rolling window / size-fold), then
 * hard-trim to the model window. Folds are opt-in: each rewrites already-sent
 * tool_result bodies and invalidates the cached prefix from that point, so the
 * default path prefers first-write spill + summary compaction.
 */
function foldForBudget(
  events: Event[],
  softBudget: number | undefined,
  hardBudget?: number,
  maxUnfoldedToolResults?: number,
  stubMemo?: Map<string, string>,
): { events: Event[]; foldedCount: number } {
  let out = events;
  let totalFolded = 0;
  const soft = softBudget && softBudget > 0 ? softBudget : undefined;
  const rolling =
    maxUnfoldedToolResults !== undefined && maxUnfoldedToolResults >= 0
      ? maxUnfoldedToolResults
      : undefined;

  if (soft !== undefined || rolling !== undefined) {
    const first = foldToolResults(events, {
      keepRecentMessages: 8,
      ...(rolling !== undefined ? { maxUnfoldedToolResults: rolling } : {}),
      // Rolling-only: skip size gate (count pressure alone). A soft budget
      // keeps the default minChars (~1200) size gate.
      ...(soft === undefined && rolling !== undefined
        ? { minChars: Number.POSITIVE_INFINITY }
        : {}),
      ...(stubMemo ? { stubMemo } : {}),
    });
    out = first.events;
    totalFolded = first.foldedCount;
  }
  if (soft) {
    for (const keep of [6, 4, 2]) {
      if (estimateEventTokens(out, estimateTokens) < soft * 0.75) break;
      const next = foldToolResults(out, {
        keepRecentMessages: keep,
        minChars: 160,
        ...(stubMemo ? { stubMemo } : {}),
      });
      totalFolded += next.foldedCount;
      out = next.events;
    }
  }
  const hard =
    hardBudget && hardBudget > 0
      ? hardBudget
      : soft;
  if (hard && estimateEventTokens(out, estimateTokens) > hard) {
    const trimmed = trimEventsToBudget(out, hard, { keepRecentMessages: 4 });
    out = trimmed.events;
    totalFolded += trimmed.foldedCount;
  }
  return { events: out, foldedCount: totalFolded };
}

// Synthetic result for a tool_use left unanswered when the turn was cut off
// (crash/restart/interrupt). Outcome is genuinely UNKNOWN — the interrupt may
// have landed after the tool started or finished. Telling the model to blindly
// re-issue would double a mutating action; verify real state before re-running.
export const INTERRUPTED_RESULT =
  "[interrupted: the turn was cut off before this tool's result was recorded, so its outcome is " +
  "UNKNOWN — it may not have run, or may have already taken effect. Do NOT blindly re-issue it. " +
  "If the call is read-only or idempotent, you may safely retry. If it could have side effects " +
  "(writing/editing files, running commands, network or data changes), first verify the actual " +
  "state (e.g. re-read the file or list the resource) or ask the user before re-running.]";

/** Interrupted after start for a `replay: "safe"` tool — re-issue is OK. */
export const INTERRUPTED_SAFE_RESULT =
  "[interrupted: the turn was cut off before this tool's result was recorded. " +
  "This call is marked replay-safe (read/network); you MAY re-issue it.]";

// Synthetic result for a tool_use that was cut off BEFORE it started executing
// — there is no `tool_started` marker, so the call never reached its handler
// (killed while waiting on permission, or before dispatch). It had no chance to
// take effect, so re-issuing it is safe regardless of whether it mutates state.
export const NOT_STARTED_RESULT =
  "[interrupted: the turn was cut off before this tool started running, so it had no effect. " +
  "It is safe to re-issue the call.]";

/**
 * Map the internal event transcript into the provider's message format.
 * Normalises the duplicated tool_call/tool_use records into one `tool_use`
 * per id, each answered by one `tool_result`, with strictly alternating roles.
 */

export function compactTranscriptToProviderMessages(
  transcript: Event[],
  fallbackUserText: string,
  images?: ImageAttachment[],
  imagesForMessageId?: string,
): ProviderMessage[] {
  transcript = projectContextEdits(transcript);
  const callsInMessages = new Set<string>();
  const resultEvents = new Set<string>();
  // Raw streamed tool_call rows cannot be retracted from append-only JSONL
  // when a retry regenerates an attempt. A direct canonical `superseded`
  // terminal row is the durable evidence that such a raw row must not re-enter
  // the model transcript on replay. Assistant-message tool_use blocks are not
  // filtered here: they are part of the sealed model-visible transcript and
  // still require pairing.
  const supersededRawCalls = new Set<string>();
  // Calls that reached execution (a `tool_started` marker was persisted). An
  // orphan with a marker sealed as outcome-unknown; without one, never-started.
  const startedCalls = new Set<string>();
  for (const e of transcript) {
    if (e.type === "message" && e.role === "assistant") {
      for (const b of e.content) if (b.type === "tool_use") callsInMessages.add(b.id);
    } else if (e.type === "tool_result") {
      resultEvents.add(e.toolCallId);
    } else if (e.type === "tool_started") {
      startedCalls.add(e.toolCallId);
    } else if (
      e.type === "tool_invocation" &&
      e.phase === "finished" &&
      e.parentToolCallId === undefined &&
      e.error?.code === "superseded"
    ) {
      supersededRawCalls.add(e.invocationId);
    }
  }

  const out: ProviderMessage[] = [];
  const emittedCalls = new Set<string>();
  const answered = new Set<string>();
  let open: string[] = [];
  let attachedImages = false;
  // Round-level image dedup: the same image often rides multiple turns; send
  // each distinct payload once and replace later identical ones with a text
  // pointer (saves ~1.5K tokens each).
  const seenImages = new Map<string, number>();
  const imageBlocksFor = (
    imgs: readonly ImageAttachment[] | undefined,
  ): ProviderMessageContent[] => {
    const blocks: ProviderMessageContent[] = [];
    for (const img of imgs ?? []) {
      // UI-only images (e.g. a generated image echoed back for inline display)
      // never enter the provider context.
      if (img.displayOnly) continue;
      if (!img.base64) continue;
      const key = `${img.mediaType}:${img.base64.length}:${img.base64.slice(0, 64)}:${img.base64.slice(-64)}`;
      const prior = seenImages.get(key);
      if (prior === undefined) {
        seenImages.set(key, seenImages.size + 1);
        // Documents (PDFs) ride the same attachment channel as images but
        // translate to provider-native document parts, not vision input.
        if (img.mediaType.startsWith("image/")) {
          blocks.push({ type: "image", mediaType: img.mediaType, base64: img.base64 });
        } else {
          blocks.push({ type: "document", mediaType: img.mediaType, base64: img.base64, ...(img.fileName ? { fileName: img.fileName } : {}) });
        }
      } else {
        blocks.push({
          type: "text",
          text: `[same image as #${prior} above — omitted to save context]`,
        });
      }
    }
    return blocks;
  };

  const push = (role: "user" | "assistant", blocks: ProviderMessageContent[]): void => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last && last.role === role) {
 // Results must lead the user turn that answers a tool_use.
      const merged = [...last.content, ...blocks];
      if (role === "user") {
        merged.sort((a, b) => Number(b.type === "tool_result") - Number(a.type === "tool_result"));
      }
      out[out.length - 1] = { role, content: merged };
    } else {
      out.push({ role, content: blocks });
    }
  };

  const pushResult = (block: ProviderMessageContent & { type: "tool_result" }, extra: ProviderMessageContent[] = []): void => {
    if (!emittedCalls.has(block.toolCallId) || answered.has(block.toolCallId)) return;
    answered.add(block.toolCallId);
    open = open.filter((id) => id !== block.toolCallId);
    push("user", [block, ...extra]);
  };

  const closeOpenCalls = (): void => {
    for (const id of open) {
      answered.add(id);
      const content = startedCalls.has(id) ? INTERRUPTED_RESULT : NOT_STARTED_RESULT;
      push("user", [{ type: "tool_result", toolCallId: id, content, isError: true, name: callNames.get(id) }]);
    }
    open = [];
  };

  const callNames = new Map<string, string>();
  const addCall = (id: string, name: string, input: unknown): ProviderMessageContent | null => {
    if (emittedCalls.has(id)) return null;
    emittedCalls.add(id);
    open.push(id);
    callNames.set(id, name);
    // Send the sealed tool_use input verbatim. Oversized args are bounded
    // once at seal time (runAgent); re-truncating here rewrites mid-history
    // relative to a previously cached full body and busts prefix cache.
    return { type: "tool_use", id, name, input };
  };

  for (const e of transcript) {
    // Attempt rows are retry-state evidence for replay/audit; they are not
    // model history even though they persist beside the sealed transcript.
    if (e.type === "attempt") continue;
    if (e.type === "user_bash") {
      // Passive context: the shell command the user ran directly. Excluded
      // entries never reach the model. Included ones become a user-role text
      // note; they do not pair with any assistant turn.
      if (!e.excludeFromContext) {
        push("user", [{ type: "text", text: userBashWireText(e) }]);
      }
      continue;
    }
    if (e.type === "browser_direct") {
      // Same passive-context shape as user_bash: user-driven, never paired
      // with an assistant turn, always eligible for the model view — the
      // user captured exactly this for later reasoning.
      push("user", [{ type: "text", text: browserDirectWireText(e) }]);
      continue;
    }
    if (e.type === "message") {
      if (e.role === "assistant") {
 // A new assistant turn while calls from an earlier one are still
 // unanswered means those were never run.
        const prev = out[out.length - 1];
        if (open.length > 0 && !(prev && prev.role === "assistant")) closeOpenCalls();
        const blocks: ProviderMessageContent[] = [];
        const strayResults: ProviderMessageContent[] = [];
        for (const b of e.content) {
          if (b.type === "text") {
            if (b.text !== "") blocks.push({ type: "text", text: b.text });
          } else if (b.type === "reasoning") {
            // Signed thinking blocks must be replayed (Anthropic rejects a
            // tool-use turn without them); unsigned reasoning from other
            // providers is audit/export only — not re-sent.
            if (b.signature) {
              blocks.push({
                type: "reasoning",
                text: b.text,
                signature: b.signature,
                ...(b.id ? { id: b.id } : {}),
              });
            }
            continue;
          } else if (b.type === "tool_use") {
            const call = addCall(b.id, b.name, b.input);
            if (call) blocks.push(call);
          } else if (b.type === "tool_result" && !resultEvents.has(b.toolCallId)) {
            strayResults.push({ type: "tool_result", toolCallId: b.toolCallId, content: b.content, isError: b.isError });
          }
        }
        push("assistant", blocks);
        for (const r of strayResults) pushResult(r as ProviderMessageContent & { type: "tool_result" });
        continue;
      }
      const blocks: ProviderMessageContent[] = [];
      for (const b of e.content) {
        if (b.type === "text") blocks.push({ type: "text", text: b.text });
      }
 // Tell the model where uploads live without putting that note in the
 // user-visible bubble (the UI renders `e.files` as chips).
      if (e.files?.length) {
        const note = formatUploadNote(e.files);
        if (note) {
          const last = blocks[blocks.length - 1];
          if (last?.type === "text") {
            last.text = last.text.trim() ? `${last.text.trim()}\n\n${note}` : note;
          } else {
            blocks.push({ type: "text", text: note });
          }
        }
      }
      let msgImages = e.images;
      if (!attachedImages && imagesForMessageId !== undefined && e.id === imagesForMessageId) {
        attachedImages = true;
        msgImages ??= images;
      }
      blocks.push(...imageBlocksFor(msgImages));
      closeOpenCalls();
      push("user", blocks);
      continue;
    }
    if (e.type === "tool_call") {
      if (callsInMessages.has(e.id) || supersededRawCalls.has(e.id)) continue;
      const call = addCall(e.id, e.name, e.input);
      if (call) push("assistant", [call]);
      continue;
    }
    if (e.type === "tool_result") {
 // Image-capable tools attach images to the tool_result; they ride as sibling
 // image blocks in the same user turn so a multimodal model sees the picture.
 // Deduped round-level.
      const imgs = imageBlocksFor(e.images);
      pushResult({ type: "tool_result", toolCallId: e.toolCallId, content: e.content, isError: e.isError, name: e.name }, imgs);
      continue;
    }
    if (e.type === "token_budget_reset") {
      closeOpenCalls();
      push("user", [{ type: "text", text: `[Context budget reset]\n${e.message}` }]);
      continue;
    }
    if (e.type === "compaction") {
      closeOpenCalls();
      const activeWork = formatCompactionActiveWork(e.activeWork);
      push("user", [{
        type: "text",
        text: `[Earlier conversation summary]\n${e.summary}${activeWork ? `\n\n${activeWork}` : ""}`,
      }]);
      continue;
    }
    if (e.type === "branch_summary") {
      closeOpenCalls();
      push("user", [{ type: "text", text: `[Branch exploration summary]\n${e.summary}` }]);
      continue;
    }
 // message_delta / plan / usage / status / error are ignored here.
  }
  closeOpenCalls();
  if (out.length === 0 && fallbackUserText) {
    const blocks: ProviderMessageContent[] = [
      { type: "text", text: fallbackUserText },
    ];
    for (const img of images ?? []) {
      blocks.push({ type: "image", mediaType: img.mediaType, base64: img.base64 });
    }
    out.push({ role: "user", content: blocks });
  }
 // Providers reject a conversation that opens on the assistant side (it
 // happens when compaction cut the leading user turn).
  if (out[0]?.role === "assistant") {
    out.unshift({ role: "user", content: [{ type: "text", text: "(continuing the conversation)" }] });
  }
  return out;
}

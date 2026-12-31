// Provider message construction for the agent loop: transcript-to-provider
// message conversion (folding, compaction, block mapping). `runAgent` calls
// `buildProviderMessages` once per turn.

import { estimateEventTokens, formatCompactionActiveWork, trimEventsToBudget } from "@codepilot/context/compaction.js";
import { projectContextEdits } from "@codepilot/context/contextTransform.js";
import { browserDirectWireText, userBashWireText } from "@codepilot/context/geometry.js";
import { estimateTokens } from "@codepilot/context/tokens.js";
import type { ImageAttachment } from "@codepilot/contracts/blocks.js";
import type { ProviderMessage, ProviderMessageContent, ReasoningReplayPolicy } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { MediaBounds } from "@codepilot/contracts/provider.js";
import { formatUploadNote } from "@codepilot/contracts/uploadNote.js";
import { boundProviderMedia, type MediaPreflightPolicy } from "./mediaLimit.js";
// ---------------------------------------------------------------------------
// Transcript → provider messages
// ---------------------------------------------------------------------------

/** Provider-request view options shared by the driver and consistency
 * reconstruction. Everything here is a provider-only transformation of the
 * logged transcript, not a change to the durable event log. */
export interface ProviderMessageOptions {
  /** Hard ceiling — must not send more than this many event tokens. */
  hardBudget?: number | undefined;
  /** Drop every inline image from the send view. Used by the payload-too-large
   * recovery path (images are the usual byte-size cause and can't be token-compacted). */
  dropImages?: boolean | undefined;
  /** Drop every signed reasoning block from the send view. Signatures bind to
   * the exact request prefix they were minted under — once the tool list,
   * system prompt, or earlier history shifts mid-session (compaction, live
   * reload) the replay is a guaranteed 400. The strip-and-retry recovery uses
   * this after the server names the failure. */
  dropReasoning?: boolean | undefined;
  /** Current wire model. Reasoning minted by a different model is dropped. */
  model?: string | undefined;
  /** Current provider adapter identity. Reasoning minted by a different
   * provider is dropped even when the model id string matches. */
  provider?: string | undefined;
  /** Current provider endpoint/baseURL provenance. Mismatched endpoints drop
   * reasoning because signatures/encrypted content are endpoint-scoped. */
  endpoint?: string | undefined;
  /** Provider replay rule so trimming estimates match the wire. */
  reasoningReplay?: ReasoningReplayPolicy | undefined;
  /** Learned media count/byte bounds applied after the view is built. */
  mediaBounds?: MediaBounds | undefined;
  /** Model capability policy for media preflight validation. */
  mediaPolicy?: MediaPreflightPolicy | undefined;
}

/** Provider-only view transforms (no token-budget trimming). */
export type ProviderViewOptions = Omit<ProviderMessageOptions, "hardBudget" | "dropReasoning">;

/**
 * Build the provider message list for a turn: history (persisted transcript)
 * + newEvents (current run). Hard-trims to `hardBudget`. Operates on a COPY.
 */
export function buildProviderMessages(
  history: readonly Event[],
  newEvents: readonly Event[],
  userText: string,
  images?: ImageAttachment[],
  opts: ProviderMessageOptions = {},
): ProviderMessage[] {
  const all = [...history, ...newEvents];
  const sendView = trimSendView(all, opts.hardBudget, opts.reasoningReplay);
  // The run's own user message is the first user message it produced; the
  // prompt's images ride on it (they are not part of the persisted event).
  const runUser = newEvents.find((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.role === "user");
  const sendEvents = sendView.map((e) => {
    const dropForeign = hasForeignReasoningProvenance(e, opts);
    const stripped = opts.dropReasoning || dropForeign ? stripEventReasoning(e) : e;
    return stripEventImages(stripped, opts.dropImages === true);
  });
  const messages = compactTranscriptToProviderMessages(sendEvents, userText, opts.dropImages ? undefined : images, runUser?.id);
  const filtered = opts.reasoningReplay ? filterReasoningForReplay(messages, opts.reasoningReplay) : messages;
  return boundProviderMedia(filtered, opts.mediaBounds, opts.mediaPolicy);
}

/** Drop reasoning blocks the active replay policy will not actually send so the
 * wire bytes and the context estimator share one policy, including per-model
 * capability overrides that differ from the adapter's dialect default. */
function filterReasoningForReplay(messages: ProviderMessage[], policy: ReasoningReplayPolicy): ProviderMessage[] {
  let lastTurnStart = -1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role !== "user") continue;
    if (m.content.some((b) => b.type !== "tool_result")) lastTurnStart = i;
  }
  let changed = false;
  const out = messages.map((m, index) => {
    if (m.role !== "assistant") return m;
    let messageChanged = false;
    const content: ProviderMessageContent[] = [];
    for (const block of m.content) {
      if (block.type !== "reasoning") {
        content.push(block);
        continue;
      }
      const inCurrentTurn = lastTurnStart < 0 || index >= lastTurnStart;
      if (policy === "full") {
        if (block.text || block.signature) {
          content.push(block);
        } else {
          messageChanged = true;
        }
        continue;
      }
      if (policy === "signed") {
        if (block.signature) {
          content.push(block);
        } else {
          messageChanged = true;
        }
        continue;
      }
      if (policy === "encrypted") {
        if (block.id && block.signature) {
          content.push(block);
        } else {
          messageChanged = true;
        }
        continue;
      }
      if (!inCurrentTurn || !block.text) {
        messageChanged = true;
        continue;
      }
      const { signature: _signature, id: _id, ...textOnly } = block;
      if (block.signature !== undefined || block.id !== undefined) messageChanged = true;
      content.push(textOnly);
    }
    if (!messageChanged) return m;
    changed = true;
    return { ...m, content };
  });
  return changed ? out : messages;
}

/** True when an assistant event's recorded reasoning provenance differs from
 * the current provider call. Legacy events without a field fall back to the
 * comparisons that field can support. */
function hasForeignReasoningProvenance(e: Event, opts: { model?: string | undefined; provider?: string | undefined; endpoint?: string | undefined }): boolean {
  if (e.type !== "message" || e.role !== "assistant") return false;
  if (opts.model && typeof e.model === "string" && e.model !== opts.model) return true;
  if (opts.provider && typeof e.provider === "string" && e.provider !== opts.provider) return true;
  if (opts.endpoint && typeof e.endpoint === "string" && e.endpoint !== opts.endpoint) return true;
  return false;
}

/** Token budget for recent user messages kept verbatim beside a streamed
 * provider-native compaction item. */
const RETAINED_USER_MESSAGE_TOKEN_BUDGET = 16_000;

const SYNTHETIC_USER_PREFIXES = ["[Earlier conversation summary]", "[Branch exploration summary]", "[Context budget reset]", "[dedup:", "[system]"];

function estimateRetainedMessageTokens(message: ProviderMessage): number {
  let total = 4;
  for (const block of message.content) {
    if (block.type === "text") total += estimateTokens(block.text);
    else if (block.type === "image" || block.type === "document" || block.type === "audio") total += 1_600;
    else total += estimateTokens(JSON.stringify(block));
  }
  return total;
}

function retainedUserMessage(message: ProviderMessage): ProviderMessage | undefined {
  if (message.role !== "user") return undefined;
  const content = message.content.filter((block) => block.type === "text" || block.type === "image" || block.type === "document" || block.type === "audio");
  if (content.length === 0) return undefined;
  if (content.every((block) => block.type === "text")) {
    const text = content.map((block) => (block.type === "text" ? block.text.trim() : "")).join("\n");
    if (SYNTHETIC_USER_PREFIXES.some((prefix) => text.startsWith(prefix))) return undefined;
  }
  return { role: "user", content };
}

/** Select the newest real user-authored messages that fit a token budget,
 * bounded for media, in original order. Used to preserve exact recent user
 * instructions beside an opaque provider-native compaction item. */
export function selectRetainedUserMessages(messages: readonly ProviderMessage[], tokenBudget = RETAINED_USER_MESSAGE_TOKEN_BUDGET): ProviderMessage[] {
  const candidates: ProviderMessage[] = [];
  for (const message of messages) {
    const retained = retainedUserMessage(message);
    if (retained) candidates.push(retained);
  }
  if (candidates.length === 0) return [];
  const bounded = boundProviderMedia(candidates);
  const entries = bounded.map((message) => ({ message, tokens: estimateRetainedMessageTokens(message) }));
  let start = entries.length;
  let total = 0;
  while (start > 0) {
    const entry = entries[start - 1]!;
    const next = total + entry.tokens;
    if (next > tokenBudget && total > 0) break;
    total = next;
    start -= 1;
  }
  return entries.slice(start).map((entry) => entry.message);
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
    return {
      ...e,
      content: e.content.filter((b) => b.type !== "reasoning"),
    } as Event;
  }
  return e;
}

/**
 * Hard-trim the send view to the model window. Tool-result bodies stay
 * verbatim; oversized payloads are already spilled to disk before they
 * enter history, and history that still exceeds the window is summarised.
 */
function trimSendView(events: Event[], hardBudget?: number, reasoningReplay?: ReasoningReplayPolicy): Event[] {
  if (!hardBudget || hardBudget <= 0) return events;
  if (estimateEventTokens(events, estimateTokens, reasoningReplay) <= hardBudget) {
    return events;
  }
  return trimEventsToBudget(events, hardBudget, { keepRecentMessages: 4, reasoningReplay }).events;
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
  "[interrupted: the turn was cut off before this tool's result was recorded. " + "This call is marked replay-safe (read/network); you MAY re-issue it.]";

// Synthetic result for a tool_use that was cut off BEFORE it started executing
// — there is no `tool_started` marker, so the call never reached its handler
// (killed while waiting on permission, or before dispatch). It had no chance to
// take effect, so re-issuing it is safe regardless of whether it mutates state.
export const NOT_STARTED_RESULT =
  "[interrupted: the turn was cut off before this tool started running, so it had no effect. " + "It is safe to re-issue the call.]";

/**
 * Map the internal event transcript into the provider's message format.
 * Normalises the duplicated tool_call/tool_use records into one `tool_use`
 * per id, each answered by one `tool_result`, with strictly alternating roles.
 */

function scanTranscriptCallState(transcript: readonly Event[]): {
  callsInMessages: Set<string>;
  resultEvents: Set<string>;
  supersededRawCalls: Set<string>;
  startedCalls: Set<string>;
} {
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
    } else if (e.type === "tool_invocation" && e.phase === "finished" && e.parentToolCallId === undefined && e.error?.code === "superseded") {
      supersededRawCalls.add(e.invocationId);
    }
  }
  return { callsInMessages, resultEvents, supersededRawCalls, startedCalls };
}

/** Map audio attachments to provider audio blocks, deduplicating repeated
 * payloads round-level so later copies become short text pointers. */
function buildProviderAudioBlocks(
  audio: readonly { mediaType: string; base64: string }[] | undefined,
  seenAudio: Map<string, number>,
): ProviderMessageContent[] {
  const blocks: ProviderMessageContent[] = [];
  for (const item of audio ?? []) {
    if (!item.base64) continue;
    const key = `${item.mediaType}:${item.base64.length}:${item.base64.slice(0, 64)}:${item.base64.slice(-64)}`;
    const prior = seenAudio.get(key);
    if (prior === undefined) {
      seenAudio.set(key, seenAudio.size + 1);
      blocks.push({ type: "audio", mediaType: item.mediaType, base64: item.base64 });
    } else {
      blocks.push({
        type: "text",
        text: `[same audio as #${prior} above — omitted to save context]`,
      });
    }
  }
  return blocks;
}

/** Map attachments to provider content parts, deduplicating repeated payloads
 * round-level so later copies become short text pointers. */
function buildProviderImageBlocks(imgs: readonly ImageAttachment[] | undefined, seenImages: Map<string, number>): ProviderMessageContent[] {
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
        blocks.push({
          type: "image",
          mediaType: img.mediaType,
          base64: img.base64,
        });
      } else {
        blocks.push({
          type: "document",
          mediaType: img.mediaType,
          base64: img.base64,
          ...(img.fileName ? { fileName: img.fileName } : {}),
        });
      }
    } else {
      blocks.push({
        type: "text",
        text: `[same image as #${prior} above — omitted to save context]`,
      });
    }
  }
  return blocks;
}

function finalizeProviderMessages(out: ProviderMessage[], fallbackUserText: string, images: ImageAttachment[] | undefined): ProviderMessage[] {
  if (out.length === 0 && fallbackUserText) {
    const blocks: ProviderMessageContent[] = [{ type: "text", text: fallbackUserText }];
    for (const img of images ?? []) {
      blocks.push({
        type: "image",
        mediaType: img.mediaType,
        base64: img.base64,
      });
    }
    out.push({ role: "user", content: blocks });
  }
  // Providers reject a conversation that opens on the assistant side (it
  // happens when compaction cut the leading user turn).
  if (out[0]?.role === "assistant") {
    out.unshift({
      role: "user",
      content: [{ type: "text", text: "(continuing the conversation)" }],
    });
  }
  return out;
}

/** Convert one assistant message's content into provider blocks, collecting
 * tool_result blocks that are not backed by a transcript result event. */
function mapAssistantContent(
  content: Extract<Event, { type: "message" }>["content"],
  addCall: (id: string, name: string, input: unknown) => ProviderMessageContent | null,
  resultEvents: Set<string>,
): {
  blocks: ProviderMessageContent[];
  strayResults: Array<ProviderMessageContent & { type: "tool_result" }>;
} {
  const blocks: ProviderMessageContent[] = [];
  const strayResults: Array<ProviderMessageContent & { type: "tool_result" }> = [];
  for (const b of content) {
    if (b.type === "text") {
      if (b.text !== "") blocks.push({ type: "text", text: b.text });
    } else if (b.type === "reasoning") {
      // Replay reasoning so each dialect can put signature / encrypted
      // content / reasoning_content / thoughtSignature back on the wire.
      // Adapters that require a signature still omit unsigned blocks.
      blocks.push({
        type: "reasoning",
        text: b.text,
        ...(b.signature ? { signature: b.signature } : {}),
        ...(b.id ? { id: b.id } : {}),
      });
    } else if (b.type === "tool_use") {
      const call = addCall(b.id, b.name, b.input);
      if (call) blocks.push(call);
    } else if (b.type === "tool_result" && !resultEvents.has(b.toolCallId)) {
      strayResults.push({
        type: "tool_result",
        toolCallId: b.toolCallId,
        content: b.content,
        isError: b.isError,
      });
    }
  }
  return { blocks, strayResults };
}

export function compactTranscriptToProviderMessages(
  transcript: Event[],
  fallbackUserText: string,
  images?: ImageAttachment[],
  imagesForMessageId?: string,
): ProviderMessage[] {
  transcript = projectContextEdits(transcript);
  const { callsInMessages, resultEvents, supersededRawCalls, startedCalls } = scanTranscriptCallState(transcript);

  const out: ProviderMessage[] = [];
  const emittedCalls = new Set<string>();
  const answered = new Set<string>();
  let open: string[] = [];
  let attachedImages = false;
  // Round-level image dedup: the same image often rides multiple turns; send
  // each distinct payload once and replace later identical ones with a text
  // pointer (saves ~1.5K tokens each).
  const seenImages = new Map<string, number>();
  const imageBlocksFor = (imgs: readonly ImageAttachment[] | undefined): ProviderMessageContent[] => buildProviderImageBlocks(imgs, seenImages);
  const seenAudio = new Map<string, number>();
  const audioBlocksFor = (audio: readonly { mediaType: string; base64: string }[] | undefined): ProviderMessageContent[] =>
    buildProviderAudioBlocks(audio, seenAudio);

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
      push("user", [
        {
          type: "tool_result",
          toolCallId: id,
          content,
          isError: true,
          name: callNames.get(id),
        },
      ]);
    }
    open = [];
  };

  const callNames = new Map<string, string>();
  const addCall = (id: string, name: string, input: unknown): ProviderMessageContent | null => {
    if (emittedCalls.has(id)) return null;
    emittedCalls.add(id);
    open.push(id);
    callNames.set(id, name);
    // Send the sealed tool_use input verbatim. Oversized args are bounded once
    // at seal time; re-truncating here would rewrite mid-history and bust
    // prefix cache.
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
        const { blocks, strayResults } = mapAssistantContent(e.content, addCall, resultEvents);
        push("assistant", blocks);
        for (const r of strayResults) pushResult(r);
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
      // Media-capable tools attach images/audio to the tool_result; they ride
      // as sibling content blocks in the same user turn so a multimodal model
      // sees/hears the result. Deduped round-level.
      const media = [...imageBlocksFor(e.images), ...audioBlocksFor(e.audio)];
      pushResult(
        {
          type: "tool_result",
          toolCallId: e.toolCallId,
          content: e.content,
          isError: e.isError,
          name: e.name,
        },
        media,
      );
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
      push("user", [
        {
          type: "text",
          text: `[Earlier conversation summary]\n${e.summary}${activeWork ? `\n\n${activeWork}` : ""}`,
        },
      ]);
      continue;
    }
    if (e.type === "branch_summary") {
      closeOpenCalls();
      push("user", [{ type: "text", text: `[Branch exploration summary]\n${e.summary}` }]);
    }
    // message_delta / plan / usage / status / error are ignored here.
  }
  closeOpenCalls();
  return finalizeProviderMessages(out, fallbackUserText, images);
}

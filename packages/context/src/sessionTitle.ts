import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { UsageInfo } from "@codepilot/contracts/blocks.js";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import { loadCwdFromDisk } from "@codepilot/session-store/cwdSidecar.js";
import { invalidateSessionIndex } from "@codepilot/session-store/derivedIndex.js";
import { loadSessionEventsSync } from "@codepilot/session-store/forkChain.js";
import { titleSidecarPath } from "@codepilot/session-store/paths.js";
import { stripThinking } from "./stripThinking.js";

/** Strip any XML/HTML-ish tags (and stray half-tags). Small models fed a
 * prompt that contains tool-call markup sometimes echo fragments like
 * `</arg_value>` or `<function_calls>` straight into the title. */
function stripTags(s: string): string {
  return s
    .replace(/<\/?[a-z][\w-]*(?:\s[^>]*)?\/?>/gi, " ") // well-formed tags
    .replace(/<\/?[a-z][\w-]*/gi, " ") // unterminated opening half-tags
    .replace(/[a-z][\w-]*>/gi, " "); // unterminated closing half-tags
}

export function sanitizeTitle(raw: string): string | null {
  if (!raw) return null;
  // Small models (e.g. MiniMax) often stream chain-of-thought as
  // `<think…</think>` text_delta. That must never become the sidebar title.
  let t = stripThinking(raw);
  // Reject before stripping: a title that is *mostly* tags/markup is model
  // noise (tool-call echo), not a real title.
  if (/<\/?(?:think|thinking|redacted_reasoning)\b/i.test(t) || /^<think\b/i.test(t)) {
    return null;
  }
  t = stripTags(t);
  t = t.replace(/^["'`]+|["'`]+$/g, "").trim();
  // Strip leading numbering like "1. " or "- ".
  t = t.replace(/^[-\d.)\s]+/, "");
  // Collapse whitespace.
  t = t.replace(/\s+/g, " ").trim();
  if (!t) return null;
  // Reject leftover meta-reasoning (English or Chinese) and echoed input that
  // is really a filesystem path, not a title.
  if (
    /^(we need|let me|i need|i'?ll|i will|the user|title only|according to|here is|here'?s|sure|okay|ok\b)/i.test(t) ||
    /^(用户|我需要|我来|我们需要|我会|根据|让我|首先|好的|标题[:：])/.test(t) ||
    /^(?:\/|~\/|[A-Za-z]:[\\/]|Users\/|home\/|\.{1,2}\/)/.test(t) ||
    isWeakTitleSource(t)
  ) {
    return null;
  }
  // Hard cap at 60 chars; the small model is asked for 10 but the fallback
  // may be longer. Truncate at a word boundary when possible.
  if (t.length > 60) {
    t = t.slice(0, 60);
    const lastSpace = t.lastIndexOf(" ");
    if (lastSpace > 30) t = t.slice(0, lastSpace);
    t = `${t.trimEnd()}…`;
  }
  return t;
}

/** Short acks / "continue" nudges must never become the title — they overwrite
 * a real first-prompt title when the late refresh re-derives it. */
export function isWeakTitleSource(text: string): boolean {
  const t = stripTags(text).replace(/\s+/g, " ").trim();
  if (!t) return true;
  if (t.length <= 2) return true;
  return /^(继续|續行|續|下一步|接着|接著|再来|再來|go on|continue|cont\.?|next|ok|okay|yes|y|好的?|行|嗯+|哦+|hai|please continue)[.!?。！？…]*$/i.test(t);
}

export function deriveTitleFromText(text: string): string {
  // Drop tool-call markup and tags before deriving a fallback, so the
  // deterministic path can't leak `</arg_value>`-style fragments either.
  const clean = stripTags(text).replace(/\s+/g, " ").trim();
  if (!clean) return "(untitled)";
  if (isWeakTitleSource(clean)) return "(untitled)";
  // Prefer the first sentence.
  const firstSentence = clean.split(/[.?!。？！\n]/)[0] ?? clean;
  return firstSentence.slice(0, 60);
}

/** User-facing prompt text for titles: prefer the displayed slash-command
 * line over the model-facing expansion, and drop the leading `/command` token
 * so a `/browser <task>` turn titles from the actual request. */
function userTitleText(e: Extract<Event, { type: "message" }>): string {
  const first = e.content.find((b) => b.type === "text");
  const shown = e.displayAs?.trim();
  if (shown) return shown.replace(/^\/[a-zA-Z][\w-]*\s+/, "").trim();
  return first?.type === "text" ? first.text.trim() : "";
}

/** First user-visible prompt text in a transcript (skips weak nudges). */
export function firstTitleWorthyUserText(events: readonly Event[]): string | undefined {
  for (const e of events) {
    if (e.type !== "message" || e.role !== "user") continue;
    const text = userTitleText(e);
    if (!text || isWeakTitleSource(text)) continue;
    return text;
  }
  return undefined;
}

/** Does the first user message look like a pasted handoff / tool-call dump
 * rather than a natural request? Such inputs make small models echo markup
 * (e.g. `</arg_value>`), so we skip the model and use a deterministic title. */
function looksLikeMarkupDump(text: string): boolean {
  return /<\/?(?:function_calls|invoke|parameter|arg_value|tool_call|antml:)/i.test(text) || (text.match(/<\/?[a-z][\w-]*[^>]*>/gi)?.length ?? 0) >= 4;
}

export async function callTitleModel(
  provider: ChatProvider,
  userText: string,
  model: string | undefined,
  onUsage?: (usage: UsageInfo, model?: string) => void,
): Promise<string | null> {
  // For markup-heavy / pasted-dump inputs, don't risk the model echoing
  // tool-call tags — use the deterministic first-sentence title instead.
  if (looksLikeMarkupDump(userText)) return null;
  const sys =
    `You generate a short, neutral session title (≤10 Chinese chars or ≤60 ASCII chars). ` +
    `Output ONLY the title itself — no XML or HTML tags, no quotes, no punctuation, ` +
    `no preamble, no explanation, and do not repeat or quote the user's input.`;
  // Strip any tool-call markup from the input so it can't prime the model to
  // echo tags back; cap length to keep the request cheap.
  const prompt = stripTags(userText).replace(/\s+/g, " ").trim().slice(0, 2000);
  const collected: string[] = [];
  const targetModel = model ?? provider.smallModel;
  let latestUsage: UsageInfo | undefined;
  try {
    for await (const ev of provider.stream({
      model: targetModel,
      messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
      systemPrompt: sys,
      maxTokens: 64,
      auxiliary: true,
    })) {
      if (ev.kind === "text_delta") collected.push(ev.text);
      else if (ev.kind === "usage") latestUsage = ev.usage;
      if (ev.kind === "error") return null;
    }
  } finally {
    if (latestUsage && onUsage) onUsage(latestUsage, targetModel);
  }
  const joined = stripThinking(collected.join("")).trim();
  return joined || null;
}

export async function extractTitleAndMeta(
  path: string,
  id: string,
): Promise<{
  title: string;
  cwd?: string | undefined;
  mode?: AgentMode | undefined;
  model?: string | undefined;
  messageCount: number;
}> {
  try {
    // Live or cold transcript, with a forked child's inherited prefix merged.
    let title = "(untitled)";
    let firstUserText = "";
    let mode: AgentMode | undefined;
    let model: string | undefined;
    let messageCount = 0;
    for (const e of loadSessionEventsSync(dirname(path), id)) {
      if (e.type === "message") {
        if (e.role === "user" || e.role === "assistant") messageCount++;
        if (e.role === "user" && !firstUserText) firstUserText = userTitleText(e);
        if (e.role === "assistant" && e.model) model = e.model;
      } else if (e.type === "model" && e.model) {
        // Explicit model-change events win over assistant message.model.
        model = e.model;
      } else if (e.type === "mode") {
        mode = e.mode;
      }
    }
    // Prefer sidecar title.
    const sidecar = await loadTitleFromDisk(id);
    if (sidecar) title = sidecar;
    else if (firstUserText) title = firstUserText.slice(0, 80);
    const cwd = await loadCwdFromDisk(id);
    return { title, cwd, mode, model, messageCount };
  } catch {
    return { title: "(untitled)", messageCount: 0 };
  }
}

/** Assign a session's display title without needing a live session handle
 * (rename-from-picker). Writes the `.title` sidecar both the metadata index
 * and the full-scan path already fold into listings; empty/whitespace removes
 * the file so the derived first-prompt title shows again. The transcript is
 * never touched. */
export async function renameSession(id: string, name: string): Promise<void> {
  const trimmed = name.trim();
  await mkdir(dirname(titleSidecarPath(id)), { recursive: true });
  if (!trimmed) {
    await rm(titleSidecarPath(id), { force: true });
    invalidateSessionIndex();
    return;
  }
  await writeFile(titleSidecarPath(id), trimmed, "utf-8");
  invalidateSessionIndex();
}

export async function loadTitleFromDisk(id: string): Promise<string | null> {
  try {
    const t = await readFile(titleSidecarPath(id), "utf-8");
    return t.trim() || null;
  } catch {
    return null;
  }
}

type TitleHost = {
  id: string;
  title: string | null;
  setTitle(title: string): void;
};

/** Persist the session title to its sidecar so listSessions never re-parses
 * the JSONL for a label. Sidecar failure is non-fatal — the title still
 * applies in memory and the next successful write carries it. */
export async function sessionSetTitleImpl(host: TitleHost, title: string): Promise<void> {
  host.setTitle(title);
  // Title is stored as a tiny sidecar so listSessions doesn't have to
  // re-parse the JSONL. Failures are non-fatal.
  try {
    await mkdir(dirname(titleSidecarPath(host.id)), { recursive: true });
    await writeFile(titleSidecarPath(host.id), title, "utf-8");
    invalidateSessionIndex();
  } catch {
    /* ignore */
  }
}

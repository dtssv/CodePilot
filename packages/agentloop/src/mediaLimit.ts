// Request-wide media budgeting and learned provider media caps. Media is
// bounded with a trigger/target hysteresis so a request only drops older
// attachments when it crosses a threshold and then settles well below it,
// keeping the replaced prefix stable between cuts for prompt caching.

import type { ProviderMessage, ProviderMessageContent } from "@codepilot/contracts/chatProvider.js";
// Buffer is available in the Node runtime hosting the agent loop.
import {
  parseMediaCountLimit,
  type MediaBounds,
  type MediaCounts,
  type MediaLimitKind,
  type MediaWindow,
} from "@codepilot/contracts/provider.js";

export type { MediaBounds, MediaCounts, MediaLimitKind, MediaWindow } from "@codepilot/contracts/provider.js";

const KINDS: readonly MediaLimitKind[] = ["image", "pdf", "video", "audio"];

const IMAGE_BYTES_TRIGGER = 25 * 1024 * 1024;
const IMAGE_BYTES_TARGET = 15 * 1024 * 1024;
const AUDIO_VIDEO_TRIGGER_BYTES = 60 * 1024 * 1024;
const AUDIO_VIDEO_TARGET_BYTES = 30 * 1024 * 1024;
const AUDIO_VIDEO_TRIGGER_COUNT = 4;
const AUDIO_VIDEO_TARGET_COUNT = 2;

const IMAGE_REMOVED =
  "[This image was removed to reduce the request size and is no longer visible. Do not make claims about its contents from memory. If needed, retrieve it again with an available tool or ask the user to attach it again.]";

type MediaBlock = Extract<ProviderMessageContent, { type: "image" | "audio" | "document" }>;

interface MediaEntry {
  messageIndex: number;
  blockIndex: number;
  kind: MediaLimitKind;
  size: number;
}

export interface MediaMeasure {
  counts: MediaCounts;
  bytes: number;
}

export interface MediaPreflightPolicy {
  /** Declared model input modalities; absent leaves modality checks to the provider. */
  modalities?: readonly string[] | undefined;
  provider?: string | undefined;
  api?: string | undefined;
}

export function mediaKindForMime(mediaType: string): MediaLimitKind | undefined {
  const mime = mediaType.toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (mime === "application/pdf") return "pdf";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return undefined;
}

function mediaBlockKind(block: MediaBlock): MediaLimitKind | undefined {
  if (block.type === "image") return "image";
  if (block.type === "audio") return "audio";
  const kind = mediaKindForMime(block.mediaType);
  return kind === "pdf" || kind === "video" || kind === "audio" ? kind : "pdf";
}

function mediaBlockBytes(block: MediaBlock): number {
  // Inline payloads are base64 strings; byte size in the request body is the
  // ASCII string length (rounded to a multiple of 4 at the source).
  return block.base64.length;
}

function collectMedia(messages: readonly ProviderMessage[]): MediaEntry[] {
  const entries: MediaEntry[] = [];
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex]!;
    for (let blockIndex = 0; blockIndex < message.content.length; blockIndex++) {
      const block = message.content[blockIndex]!;
      if (block.type !== "image" && block.type !== "audio" && block.type !== "document") continue;
      const kind = mediaBlockKind(block);
      if (!kind) continue;
      entries.push({ messageIndex, blockIndex, kind, size: mediaBlockBytes(block) });
    }
  }
  return entries;
}

/** Counts sendable media blocks per kind and sums inline payload bytes. */
export function measureProviderMedia(messages: readonly ProviderMessage[]): MediaMeasure {
  const counts: MediaCounts = { image: 0, pdf: 0, video: 0, audio: 0 };
  let bytes = 0;
  for (const entry of collectMedia(messages)) {
    counts[entry.kind] += 1;
    bytes += entry.size;
  }
  return { counts, bytes };
}

function looksLikeBase64(value: string): boolean {
  if (value.length === 0 || value.length % 4 !== 0) return false;
  const head = value.slice(0, 256);
  const tail = value.slice(-256);
  return /^[A-Za-z0-9+/]*={0,2}$/.test(head) && /^[A-Za-z0-9+/]*={0,2}$/.test(tail);
}

function sniffMediaMime(base64: string): string | undefined {
  try {
    const bytes = Buffer.from(base64.slice(0, 32), "base64");
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return "image/webp";
    }
    if (bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d) {
      return "application/pdf";
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function pdfLooksEncrypted(base64: string): boolean {
  try {
    const headBytes = Buffer.from(base64.slice(0, 2048), "base64").toString("latin1");
    if (!/%PDF-\d\.\d/.test(headBytes)) return true;
    const tailBase64 = Math.min(base64.length, 24_000);
    let start = base64.length - tailBase64;
    start -= start % 4;
    const tail = Buffer.from(base64.slice(start), "base64").toString("latin1");
    return /\/Encrypt\s*(?:<<|\d+\s+\d+\s+R)/.test(tail);
  } catch {
    return true;
  }
}

function modalityAllows(kind: MediaLimitKind, modalities: readonly string[] | undefined): boolean {
  if (!modalities || modalities.length === 0) return true;
  const hasNonText = modalities.some((modality) => modality !== "text");
  if (kind === "image" || kind === "pdf") {
    if (modalities.includes("image")) return true;
    // Catalog default ["text"] is not reliable negative evidence for image
    // support (many gateways omit modalities); explicit multimodal lists are.
    return !hasNonText;
  }
  if (kind === "audio") return modalities.includes("audio");
  return modalities.includes("video");
}

/** Shared model-facing notice for a media block removed by preflight. Keeps
 * the instruction explicit that the explanation must follow the user's own
 * language, rather than leaking this English control text into the reply. */
export function mediaPreflightNotice(label: string, reason: string): string {
  return (
    `[Media unavailable: cannot read ${label} (${reason}). Do not guess or describe its contents; ` +
    `explain this to the user in their own language and ask for a valid replacement if needed.]`
  );
}

function preflightBlock(
  block: MediaBlock,
  policy: MediaPreflightPolicy | undefined,
): ProviderMessageContent | undefined {
  const kind = mediaBlockKind(block);
  if (!kind) return undefined;
  const label = block.type === "document" && block.fileName ? `"${block.fileName}"` : kind;
  if (block.type === "image") {
    if (!looksLikeBase64(block.base64)) {
      return { type: "text", text: mediaPreflightNotice(label, "the image data is empty or not valid base64") };
    }
    const detected = sniffMediaMime(block.base64);
    if (detected && !detected.startsWith("image/")) {
      return { type: "text", text: mediaPreflightNotice(label, `unsupported image format: ${detected}`) };
    }
    if (!modalityAllows("image", policy?.modalities)) {
      return { type: "text", text: mediaPreflightNotice(label, "this model does not support image input") };
    }
    if (detected && detected !== block.mediaType.toLowerCase()) {
      return { ...block, mediaType: detected };
    }
    return undefined;
  }
  if (block.type === "audio") {
    if (!looksLikeBase64(block.base64)) {
      return { type: "text", text: mediaPreflightNotice(label, "the audio data is empty or not valid base64") };
    }
    if (!modalityAllows("audio", policy?.modalities)) {
      return { type: "text", text: mediaPreflightNotice(label, "this model does not support audio input") };
    }
    return undefined;
  }
  if (!looksLikeBase64(block.base64)) {
    return { type: "text", text: mediaPreflightNotice(label, "the document data is empty or not valid base64") };
  }
  if (kind === "pdf") {
    if (pdfLooksEncrypted(block.base64)) {
      return {
        type: "text",
        text: mediaPreflightNotice(label, "the PDF is invalid or password protected; ask for an unprotected copy"),
      };
    }
    if (!modalityAllows("pdf", policy?.modalities)) {
      return { type: "text", text: mediaPreflightNotice(label, "this model does not support PDF document input") };
    }
  } else if (!modalityAllows(kind, policy?.modalities)) {
    return { type: "text", text: mediaPreflightNotice(label, `this model does not support ${kind} input`) };
  }
  return undefined;
}

/** Validate inline media before it reaches the provider: repair detected image
 * MIME types, reject corrupt base64, encrypted PDFs, and media modalities the
 * model explicitly does not accept (replacing those blocks with a concise
 * error note instead of poisoning the session with repeated 400s). */
export function validateProviderMedia(
  messages: readonly ProviderMessage[],
  policy?: MediaPreflightPolicy,
): ProviderMessage[] {
  let anyChanged = false;
  const out = messages.map((message) => {
    let changed = false;
    const content = message.content.map((block) => {
      if (block.type !== "image" && block.type !== "audio" && block.type !== "document") return block;
      const replacement = preflightBlock(block, policy);
      if (!replacement) return block;
      changed = true;
      return replacement;
    });
    if (!changed) return message;
    anyChanged = true;
    return { ...message, content };
  });
  return anyChanged ? out : (messages as ProviderMessage[]);
}

function noteFor(kind: MediaLimitKind): string {
  if (kind === "image") return IMAGE_REMOVED;
  const label = kind === "pdf" ? "PDF" : kind === "video" ? "video" : "audio";
  return `[This ${label} was removed to reduce the request size and is no longer available. Do not make claims about its contents from memory. If needed, retrieve it again with an available tool or ask the user to attach it again.]`;
}

function boundPass(
  messages: readonly ProviderMessage[],
  matches: (kind: MediaLimitKind) => boolean,
  trigger: { bytes: number; count: number },
  target: { bytes: number; count: number },
): readonly ProviderMessage[] {
  const entries = collectMedia(messages).filter((entry) => matches(entry.kind));
  if (entries.length === 0) return messages;
  let cut = 0;
  let kept = 0;
  for (let index = 0; index < entries.length; index++) {
    kept += entries[index]!.size;
    if (kept <= trigger.bytes && index + 1 - cut <= trigger.count) continue;
    while (kept > target.bytes || index + 1 - cut > target.count) {
      kept -= entries[cut++]!.size;
    }
  }
  if (cut === 0) return messages;
  const replacements = new Map<number, Map<number, ProviderMessageContent>>();
  for (let index = 0; index < cut; index++) {
    const entry = entries[index]!;
    let byBlock = replacements.get(entry.messageIndex);
    if (!byBlock) {
      byBlock = new Map();
      replacements.set(entry.messageIndex, byBlock);
    }
    byBlock.set(entry.blockIndex, { type: "text", text: noteFor(entry.kind) });
  }
  let changed = false;
  const out = messages.map((message, messageIndex) => {
    const byBlock = replacements.get(messageIndex);
    if (!byBlock) return message;
    changed = true;
    return {
      ...message,
      content: message.content.map((block, blockIndex) => byBlock.get(blockIndex) ?? block),
    };
  });
  return changed ? out : messages;
}

/** Compute which flattened media entries would be dropped under the same
 * default/learned bounds. Entries follow request order. */
export function droppedMediaIndices(
  entries: readonly { kind: MediaLimitKind; bytes: number }[],
  bounds?: MediaBounds,
): Set<number> {
  let alive = entries.map((_, index) => index);
  const apply = (
    matches: (kind: MediaLimitKind) => boolean,
    triggerBytes: number,
    triggerCount: number,
    targetBytes: number,
    targetCount: number,
  ): void => {
    const matching = alive.filter((index) => matches(entries[index]!.kind));
    if (matching.length === 0) return;
    let cut = 0;
    let kept = 0;
    for (let pos = 0; pos < matching.length; pos++) {
      kept += entries[matching[pos]!]!.bytes;
      if (kept <= triggerBytes && pos + 1 - cut <= triggerCount) continue;
      while (kept > targetBytes || pos + 1 - cut > targetCount) {
        kept -= entries[matching[cut++]!]!.bytes;
      }
    }
    if (cut === 0) return;
    const dropped = new Set(matching.slice(0, cut));
    alive = alive.filter((index) => !dropped.has(index));
  };
  apply((kind) => kind === "image", IMAGE_BYTES_TRIGGER, Infinity, IMAGE_BYTES_TARGET, Infinity);
  apply(
    (kind) => kind === "audio" || kind === "video",
    AUDIO_VIDEO_TRIGGER_BYTES,
    AUDIO_VIDEO_TRIGGER_COUNT,
    AUDIO_VIDEO_TARGET_BYTES,
    AUDIO_VIDEO_TARGET_COUNT,
  );
  if (bounds?.counts) {
    for (const kind of KINDS) {
      const window = bounds.counts[kind];
      if (!window) continue;
      apply((candidate) => candidate === kind, Infinity, window.trigger, Infinity, window.target);
    }
  }
  if (bounds?.totalBytes) {
    apply(
      (kind) => KINDS.includes(kind),
      bounds.totalBytes.trigger,
      Infinity,
      bounds.totalBytes.target,
      Infinity,
    );
  }
  const kept = new Set(alive);
  const droppedIndices = new Set<number>();
  for (let index = 0; index < entries.length; index++) {
    if (!kept.has(index)) droppedIndices.add(index);
  }
  return droppedIndices;
}

/** Keep the newest inline media within default and learned bounds, replacing
 * older blocks with retrieval notes. Runs on every provider request. */
export function boundProviderMedia(
  messages: readonly ProviderMessage[],
  overrides?: MediaBounds,
  policy?: MediaPreflightPolicy,
): ProviderMessage[] {
  let current: readonly ProviderMessage[] = validateProviderMedia(messages, policy);
  current = boundPass(
    current,
    (kind) => kind === "image",
    { bytes: IMAGE_BYTES_TRIGGER, count: Infinity },
    { bytes: IMAGE_BYTES_TARGET, count: Infinity },
  );
  current = boundPass(
    current,
    (kind) => kind === "audio" || kind === "video",
    { bytes: AUDIO_VIDEO_TRIGGER_BYTES, count: AUDIO_VIDEO_TRIGGER_COUNT },
    { bytes: AUDIO_VIDEO_TARGET_BYTES, count: AUDIO_VIDEO_TARGET_COUNT },
  );
  if (overrides?.counts) {
    for (const kind of KINDS) {
      const window = overrides.counts[kind];
      if (!window) continue;
      current = boundPass(
        current,
        (candidate) => candidate === kind,
        { bytes: Infinity, count: window.trigger },
        { bytes: Infinity, count: window.target },
      );
    }
  }
  if (overrides?.totalBytes) {
    const window = overrides.totalBytes;
    current = boundPass(
      current,
      (kind) => KINDS.includes(kind),
      { bytes: window.trigger, count: Infinity },
      { bytes: window.target, count: Infinity },
    );
  }
  return current as ProviderMessage[];
}

function toWindow(count: number): MediaWindow {
  return { trigger: count, target: count <= 1 ? count : Math.max(1, Math.floor(count * 0.75)) };
}

/** Route/session-scoped learned media caps. Route count caps are shared across
 * sessions; session caps are tighter and cleared when compaction shrinks the
 * session history. */
export class MediaLimitStore {
  #routeCounts = new Map<string, Partial<Record<MediaLimitKind, MediaWindow>>>();
  #sessions = new Map<string, Map<string, MediaBounds>>();

  bounds(sessionId: string, routeKey: string): MediaBounds | undefined {
    const route = this.#routeCounts.get(routeKey);
    const session = this.#sessions.get(sessionId)?.get(routeKey);
    if (!route && !session) return undefined;
    let counts: Partial<Record<MediaLimitKind, MediaWindow>> | undefined;
    for (const kind of KINDS) {
      const r = route?.[kind];
      const s = session?.counts?.[kind];
      const chosen = r && s ? (r.trigger <= s.trigger ? r : s) : (r ?? s);
      if (chosen) {
        counts ??= {};
        counts[kind] = chosen;
      }
    }
    if (!counts && !session?.totalBytes) return undefined;
    return {
      ...(counts ? { counts } : {}),
      ...(session?.totalBytes ? { totalBytes: session.totalBytes } : {}),
    };
  }

  #setSessionBounds(sessionId: string, routeKey: string, patch: MediaBounds): void {
    let byRoute = this.#sessions.get(sessionId);
    if (!byRoute) {
      byRoute = new Map();
      this.#sessions.set(sessionId, byRoute);
    }
    const existing = byRoute.get(routeKey);
    byRoute.set(routeKey, {
      ...existing,
      ...patch,
      ...(existing?.counts || patch.counts ? { counts: { ...existing?.counts, ...patch.counts } } : {}),
    });
  }

  /** Record a provider media-count rejection and tighten the applicable cap.
   * Returns true when the retry will send fewer media of the affected kinds. */
  recordCountFailure(sessionId: string, routeKey: string, message: string, sent: MediaCounts): boolean {
    const parsed = parseMediaCountLimit(message);
    if (!parsed) return false;
    const route = this.#routeCounts.get(routeKey);
    const session = this.#sessions.get(sessionId)?.get(routeKey);
    const perTurn = /\bper (?:turn|message)\b/i.test(message);
    let nextRoute = route;
    let nextCounts = session?.counts;
    let willShrink = false;
    for (const kind of parsed.kinds) {
      const count = sent[kind] ?? 0;
      if (count === 0) continue;
      const prev = Math.min(route?.[kind]?.trigger ?? Infinity, session?.counts?.[kind]?.trigger ?? Infinity);
      if (parsed.max !== undefined && parsed.max < count && parsed.max < prev) {
        const window = toWindow(parsed.max);
        willShrink = true;
        if (parsed.max !== undefined && !perTurn) {
          nextRoute = { ...nextRoute, [kind]: window };
        } else {
          nextCounts = { ...nextCounts, [kind]: window };
        }
        continue;
      }
      if (prev < count && (parsed.max === undefined || parsed.max >= prev)) {
        willShrink = true;
        continue;
      }
      const halved =
        count <= 1
          ? parsed.max === 0 && prev > 0
            ? 0
            : undefined
          : Math.max(1, Math.floor(Math.min(count, prev) / 2));
      if (halved === undefined || halved >= prev) continue;
      nextCounts = { ...nextCounts, [kind]: toWindow(halved) };
      willShrink = true;
    }
    if (!willShrink) return false;
    if (nextRoute !== route && nextRoute) this.#routeCounts.set(routeKey, nextRoute);
    if (nextCounts !== session?.counts && nextCounts) this.#setSessionBounds(sessionId, routeKey, { counts: nextCounts });
    return true;
  }

  /** Tighten the session's inline media byte budget after a payload-too-large
   * rejection. Returns true when a retry will drop at least one old item. */
  recordPayloadFailure(sessionId: string, routeKey: string, sentBytes: number): boolean {
    if (sentBytes <= 0) return false;
    const prev = this.#sessions.get(sessionId)?.get(routeKey)?.totalBytes?.trigger;
    const trigger = prev === undefined ? sentBytes - 1 : Math.min(prev - 1, sentBytes - 1);
    if (trigger < 0) return false;
    this.#setSessionBounds(sessionId, routeKey, {
      totalBytes: { trigger, target: Math.floor(trigger / 2) },
    });
    return true;
  }

  clearSession(sessionId: string): void {
    this.#sessions.delete(sessionId);
  }
}

// Token estimation + context-window fallback (config is the source of truth).
// `estimateTokens` delegates to a swappable tokenizer: a zero-dependency
// heuristic by default, or `gpt-tokenizer` (o200k_base) if installed.

import { resolveConfiguredModelCapabilities } from "@codepilot/providers/activeProvider.js";
import { DEFAULT_MODEL_CONTEXT_WINDOW, DEFAULT_MODEL_MAX_OUTPUT_TOKENS } from "@codepilot/contracts/modelCapabilities.js";
import { lookupModelCost } from "@codepilot/providers/modelCosts.js";

/** A single estimator. Pure, total, no allocation beyond locals. */
type TokenEstimator = (text: string) => number;

/** The active tokenizer. Swappable via setTokenizer; defaults to heuristic. */
let activeTokenizer: TokenEstimator = heuristicTokens;

/** Install a custom tokenizer for all subsequent estimation. */
export function setTokenizer(fn: TokenEstimator): void {
  activeTokenizer = fn;
}

/** Restore the built-in zero-dependency heuristic tokenizer. */
export function resetTokenizer(): void {
  activeTokenizer = heuristicTokens;
}

/** The tokenizer currently in effect. */
export function getActiveTokenizer(): TokenEstimator {
  return activeTokenizer;
}

/** True once a real (non-heuristic) tokenizer has been installed. */
export function hasRealTokenizer(): boolean {
  return activeTokenizer !== heuristicTokens;
}

/**
 * Install `gpt-tokenizer` as the active tokenizer if available. Returns true
 * on success, false when it stayed on the heuristic. Safe to call repeatedly
 * and never throws.
 */
export async function tryLoadRealTokenizer(): Promise<boolean> {
  if (hasRealTokenizer()) return true;
  try {
    // o200k_base covers GPT-4o / 4.1 / 5 and is a close proxy for Claude /
    // other modern models — far better than the heuristic for all of them
    // (which undercounts code by ~half). Loaded lazily (~50 ms) so commands
    // that never budget tokens don't pay for it; the literal specifier keeps
    // it inside the Bun-compiled binary.
    const { countTokens } = await import("gpt-tokenizer/encoding/o200k_base");
    setTokenizer(memoizeLarge((text) => (text ? countTokens(text) : 0)));
    return true;
  } catch {
    return false; // keep the heuristic
  }
}

/** Strings re-estimated every model step (the whole history) are cached by
 * content once they are long enough for BPE to cost more than the lookup. */
const MEMO_MIN_CHARS = 512;
const MEMO_MAX_ENTRIES = 4096;

function memoizeLarge(fn: TokenEstimator): TokenEstimator {
  const cache = new Map<string, number>();
  return (text) => {
    if (text.length < MEMO_MIN_CHARS) return fn(text);
    const hit = cache.get(text);
    if (hit !== undefined) return hit;
    const n = fn(text);
    if (cache.size >= MEMO_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
    cache.set(text, n);
    return n;
  };
}

/** Estimate tokens for a single text string (via the active tokenizer). */
export function estimateTokens(text: string): number {
  return activeTokenizer(text);
}

/**
 * Zero-dependency heuristic tokenizer (character-class scan): CJK = 1 token/char,
 * word runs = 0.75 tokens/word, code punctuation = 1 token/3 chars, whitespace
 * = 0. Not a BPE match; see module header for the accurate opt-in path.
 */
export function heuristicTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let word = 0;
  let code = 0;
  let inWord = false;
  // A whitespace-only string contributes 0 tokens, carved out inline: a char
  // in the trim whitespace class never sets `nonWhitespace`, so the scan
  // returns 0 for it without the separate trim() pass (which would copy the
  // string) and without the `Math.max(1, ...)` floor applying.
  let nonWhitespace = false;
  for (let i = 0; i < text.length; i++) {
    const bits = CHAR_CLASS[text.charCodeAt(i)]!;
    if (!nonWhitespace && (bits & WS_BIT) === 0) nonWhitespace = true;
    // CJK Unified Ideographs, Hiragana, Katakana, Hangul, fullwidth, etc.
    if (bits & CJK_BIT) {
      if (inWord) {
        word += 1;
        inWord = false;
      }
      cjk += 1;
      continue;
    }
    // Letters / digits / underscore that form "words" (identifiers, English,
    // Greek / Cyrillic / Latin extended).
    if (bits & WORD_BIT) {
      if (!inWord) {
        word += 1;
        inWord = true;
      }
      continue;
    }
    // End a word if we just hit a non-word.
    if (inWord) inWord = false;
    // Code punctuation: count every 3rd char as one token. Cheaper than
    // counting every brace and is close enough for the budget decisions
    // compaction makes.
    if (bits & CODE_BIT) {
      code += 1;
    }
  }
  if (!nonWhitespace) return 0;
  // cjk: 1 token per character. words: 0.75 tokens per word. code punctuation
  // is 1 token per 3 characters. round up so a one-character string still
  // claims at least 1 token.
  const est = cjk + word * 0.75 + code / 3;
  return Math.max(1, Math.ceil(est));
}

const CJK_BIT = 1;
const WORD_BIT = 2;
const CODE_BIT = 4;
const WS_BIT = 8;

/** Per-code-unit classification bitmap: one indexed lookup replaces the
 * range-cascade a branchy scan would run per character — measured ~2.5x
 * faster on realistic mixed prose/code/CJK corpora, identical output. */
const CHAR_CLASS = buildCharClassTable();

function buildCharClassTable(): Uint8Array {
  const table = new Uint8Array(0x10000);
  const mark = (lo: number, hi: number, bit: number) => {
    for (let c = lo; c <= hi; c++) table[c]! |= bit;
  };
  // CJK Unified, Ext A, Hiragana, Katakana, Hangul syllables, fullwidth, CJK symbols.
  mark(0x4e00, 0x9fff, CJK_BIT);
  mark(0x3400, 0x4dbf, CJK_BIT);
  mark(0x3040, 0x309f, CJK_BIT);
  mark(0x30a0, 0x30ff, CJK_BIT);
  mark(0xac00, 0xd7af, CJK_BIT);
  mark(0xff00, 0xffef, CJK_BIT);
  mark(0x3000, 0x303f, CJK_BIT);
  // a-z A-Z 0-9 _ plus Greek / Cyrillic / Latin extended.
  mark(0x30, 0x39, WORD_BIT);
  mark(0x41, 0x5a, WORD_BIT);
  mark(0x61, 0x7a, WORD_BIT);
  table[0x5f]! |= WORD_BIT;
  mark(0x0370, 0x03ff, WORD_BIT);
  mark(0x0400, 0x04ff, WORD_BIT);
  mark(0xc0, 0x024f, WORD_BIT);
  // {}[]()<>:=;,.+-/*&|^!~?`'"@#$\
  for (const ch of "{}[]()<>:=;,.+-/*&|^!~?`'\"@#$\\") {
    table[ch.charCodeAt(0)]! |= CODE_BIT;
  }
  // The trim() whitespace set: the scan's whitespace-only carve-out must agree
  // with the class trim() would strip.
  mark(0x09, 0x0d, WS_BIT);
  table[0x20]! |= WS_BIT;
  table[0xa0]! |= WS_BIT;
  table[0x1680]! |= WS_BIT;
  mark(0x2000, 0x200a, WS_BIT);
  table[0x2028]! |= WS_BIT;
  table[0x2029]! |= WS_BIT;
  table[0x202f]! |= WS_BIT;
  table[0x205f]! |= WS_BIT;
  table[0x3000]! |= WS_BIT;
  table[0xfeff]! |= WS_BIT;
  return table;
}

/**
 * Flat per-image token estimate — a conservative mid-range constant (provider
 * image tokenisation is model-specific). Single source of truth: both
 * `estimateMessagesTokens` and `estimateEventsTokens` price images through it.
 */
export const IMAGE_TOKEN_ESTIMATE = 1_600;

/** Page count of a PDF buffer, counted crudely from page-object markers. The
 * scan is one-pass latin1 and never throws; compressed object streams hide
 * page objects, so this is a floor rather than an exact count. */
export function countPdfPages(buf: Buffer): number {
  const text = buf.toString("latin1");
  // Whitespace between /Type and /Page is legal PDF and common in the wild;
  // the trailing negative check keeps the /Pages page-tree root out.
  const matches = text.match(/\/Type\s*\/Page(?![s\w])/g);
  return Math.max(1, matches?.length ?? 0);
}

/** Memoized page counts keyed by the base64 payload — the same attachment is
 * re-estimated every turn, and decoding a 20 MB document each time would tax
 * the hot path. */
const PDF_PAGE_CACHE_MAX = 256;
const pdfPageCache = new Map<string, number>();

function pdfPagesForBase64(base64: string): number {
  const hit = pdfPageCache.get(base64);
  if (hit !== undefined) return hit;
  let pages = 1;
  try {
    pages = countPdfPages(Buffer.from(base64, "base64"));
  } catch {
    pages = 1;
  }
  if (pdfPageCache.size >= PDF_PAGE_CACHE_MAX) pdfPageCache.delete(pdfPageCache.keys().next().value!);
  pdfPageCache.set(base64, pages);
  return pages;
}

/** Typed token estimate for one media attachment. Images use the flat
 * provider-independent estimate; PDF pages each cost image-scale tokens, so a
 * document scales with its page count instead of masquerading as one image. */
export function mediaTokenEstimate(mediaType: string | undefined, base64: string): number {
  if (mediaType === "application/pdf") {
    return pdfPagesForBase64(base64) * IMAGE_TOKEN_ESTIMATE;
  }
  return IMAGE_TOKEN_ESTIMATE;
}

/** Estimate tokens for an array of provider-shaped messages. */
export function estimateMessagesTokens(
  messages: ReadonlyArray<{
    role: string;
    content: string | ReadonlyArray<Record<string, unknown>>;
  }>,
): number {
  let total = 0;
  for (const m of messages) {
    total += 4; // per-message framing overhead (role + delimiters)
    const c = m.content;
    if (typeof c === "string") {
      total += estimateTokens(c);
    } else if (Array.isArray(c)) {
      for (const b of c) {
        if (b && typeof b === "object" && b.type === "text" && typeof b.text === "string") {
          total += estimateTokens(b.text);
        } else if (b && typeof b === "object" && b.type === "image") {
          total += IMAGE_TOKEN_ESTIMATE;
        } else {
          total += estimateTokens(JSON.stringify(b));
        }
      }
    }
  }
  return total;
}

/** Estimate tokens for a serialised block (used for tool results, plan, etc.). */
export function estimateObjectTokens(value: unknown): number {
  if (value == null) return 0;
  return estimateTokens(typeof value === "string" ? value : JSON.stringify(value));
}

// ---------------------------------------------------------------------------
// Context-window fallback when `config.contextWindow` is unset. Per-model
// budgets live in provider `modelCapabilities` — not a hard-coded id table.
// ---------------------------------------------------------------------------

interface ModelContextWindow {
  /** Total context window in tokens (input + output). */
  contextWindow: number;
  /** Soft cap for "should I plan to compact?" — defaults to 80% of context. */
  compactionThreshold: number;
  /** Maximum output tokens the model can produce per turn (best-effort). */
  maxOutputTokens: number;
}

/** Per-model capabilities as configured on the active provider preset
 * (`providers[id].modelCapabilities[model]`) — the fields the context-window
 * fallback cares about. */
interface ModelWindowCapabilities {
  contextWindow?: number | undefined;
  maxOutputTokens?: number | undefined;
  modalities?: import("@codepilot/contracts/modelCapabilities.js").ModelModality[] | undefined;
  reasoningReplay?: import("@codepilot/contracts/chatProvider.js").ReasoningReplayPolicy | undefined;
  truncationPolicy?: import("@codepilot/contracts/modelCapabilities.js").ModelTruncationPolicy | undefined;
  autoCompactScope?: import("@codepilot/contracts/modelCapabilities.js").ModelAutoCompactScope | undefined;
  instructionsRef?: string | undefined;
}

/** Resolve the configured capabilities for a model against the config's
 * active provider. Best-effort: returns undefined when the config carries no
 * per-model entry. */
export function capabilitiesForModel(
  config: {
    provider?: string | undefined;
    providers?: Record<
      string,
      {
        modelCapabilities?: Record<string, ModelWindowCapabilities | undefined>;
      }
    >;
  },
  model: string | undefined,
): ModelWindowCapabilities | undefined {
  if (!model || !config.provider) return undefined;
  return resolveConfiguredModelCapabilities(config, model);
}

/** Window used when `config.contextWindow` is unset. Prefers the provider's
 * per-model capabilities (configured on the preset); the generic default is
 * only a last resort — new models do not need an entry here. */
export function lookupContextWindow(
  _model?: string | undefined,
  fallback = DEFAULT_MODEL_CONTEXT_WINDOW,
  capabilities?: ModelWindowCapabilities,
): ModelContextWindow {
  const contextWindow = capabilities?.contextWindow ?? fallback;
  const threshold = Math.floor(contextWindow * 0.8);
  return {
    contextWindow,
    compactionThreshold: threshold,
    maxOutputTokens: capabilities?.maxOutputTokens ?? DEFAULT_MODEL_MAX_OUTPUT_TOKENS,
  };
}

/** @deprecated Use `compactionGeometry` / `resolveCompactionPolicy` instead. */
export function resolveCompactionThreshold(model: string | undefined, configWindow: number | undefined): number {
  if (typeof configWindow === "number" && configWindow > 0) {
    return Math.floor(configWindow * 0.8);
  }
  return lookupContextWindow(model).compactionThreshold;
}

// ---------------------------------------------------------------------------
// Cost estimation (USD per 1M tokens, public list prices as of 2025)
// ---------------------------------------------------------------------------

/**
 * Estimate USD cost of one usage record; undefined when the model is unknown.
 * Prices come from `config/modelCosts.ts` (bundled seed + GitHub catalog).
 * Cache-write = 1.25x input; cache-read = catalog's cacheRead or input * 0.1.
 */
export function estimateCostUSD(
  model: string | undefined,
  usage: {
    input?: number | undefined;
    output?: number | undefined;
    cacheRead?: number | undefined;
    cacheWrite?: number | undefined;
  },
): number | undefined {
  const id = (model ?? "").toLowerCase().trim();
  const entry = lookupModelCost(id);
  if (!entry) return undefined;
  // Prompt length counts fresh input + cache reads + cache writes; providers
  // with a long-context band price the whole request at the higher tier.
  const promptTokens = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  const threshold = entry.longContextThreshold ?? 200_000;
  const tier = entry.longContext && promptTokens > threshold ? entry.longContext : entry;
  const { input, output, cacheRead } = tier;
  const cacheWrite = tier.cacheWrite ?? input * 1.25;
  const m = 1_000_000;
  return (
    ((usage.input ?? 0) / m) * input +
    ((usage.output ?? 0) / m) * output +
    ((usage.cacheRead ?? 0) / m) * (cacheRead ?? input * 0.1) +
    ((usage.cacheWrite ?? 0) / m) * cacheWrite
  );
}

/** Sum of events' token estimates, using the segmented estimator by default. */
export function estimateEventsTokens<T>(events: ReadonlyArray<T>, serialize: (e: T) => string | number): number {
  let total = 0;
  for (const e of events) {
    const s = serialize(e);
    if (typeof s === "number") total += s;
    else total += estimateTokens(s);
  }
  return total;
}

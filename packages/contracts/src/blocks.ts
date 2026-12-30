export interface TextBlock {
  type: "text";
  text: string;
}

export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
}

/** Origin metadata for a model-visible tool invocation, persisted on lifecycle events. */
export interface ToolInvocationInfo {
  source: "builtin" | "mcp" | "plugin";
  mcpServer?: string | undefined;
  mcpToolName?: string | undefined;
  pluginName?: string | undefined;
}

type ToolErrorCode =
  | "unknown_tool"
  | "permission_denied"
  | "hook_blocked"
  | "validation_failed"
  | "sandbox_denied"
  | "timeout"
  | "cancelled"
  | "interrupted"
  | "superseded"
  | "outcome_unknown"
  | "tool_crash"
  | "output_overflow"
  | "repetition_refused";

export interface ToolErrorInfo {
  code: ToolErrorCode;
  retryable: boolean;
  origin: "permission" | "sandbox" | "hook" | "tool" | "runtime" | "user";
}

export interface ToolResultBlock {
  type: "tool_result";
  toolCallId: string;
  content: string;
  isError?: boolean | undefined;
  error?: ToolErrorInfo | undefined;
  artifactRef?: string | undefined;
  /** Tool (function) name — providers whose wire format keys responses by
   * function name (e.g. Gemini functionResponse.name) need this, since the
   * call id alone does not identify the function. */
  name?: string | undefined;
}

/** Extended-thinking / chain-of-thought text (Anthropic thinking, Gemini
 * thought parts, etc.). Persisted on the assistant `message` for replay and
 * export; adapters put signature, encrypted content, or thought text back on
 * the wire when the same model continues the turn. */
export interface ReasoningBlock {
  type: "reasoning";
  text: string;
  /** Provider-issued signature over this thinking block (Anthropic). Required
   * to replay the block on later turns once tool results follow. */
  signature?: string | undefined;
  /** Provider item id for OpenAI Responses reasoning items; required to replay
   * encrypted reasoning on later stateless turns. */
  id?: string | undefined;
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock | ReasoningBlock;

/** Plan step progress.
 * Abandoned work is omitted from the next `plan` update, not kept as a status.
 * Stuck work: ask the user (or `goal_status: blocked` inside a goal loop). */
type PlanStepStatus = "pending" | "in_progress" | "completed";

export interface PlanStep {
  id: string;
  title: string;
  status: PlanStepStatus;
}

/** Coerce legacy / unknown plan statuses (e.g. historical `blocked`) to a
 * supported value so resumed JSONL and old plan files still type-check. */
export function normalizePlanStepStatus(raw: string): PlanStepStatus {
  if (raw === "completed" || raw === "in_progress" || raw === "pending") return raw;
  return "pending";
}

export interface UsageInfo {
  /** Input tokens billed at FULL price — the uncached portion only.
   * INVARIANT (normalized at every provider mapping): excludes both cacheRead
   * and cacheWrite. Providers differ on the wire — OpenAI/Gemini report
   * prompt tokens inclusive of the cached portion, Anthropic exclusive —
   * and the mapping layer subtracts so consumers never guess. Cost
   * estimation depends on this invariant; before it was enforced, cached
   * tokens were double-billed at full price for inclusive providers. */
  input: number;
  output: number;
  /** Tokens served FROM cache (subset of the prompt, billed at the
   * discounted cache-read rate). Never overlapping `input`. */
  cacheRead?: number | undefined;
  /** Tokens written TO cache this request (billed at the write premium). */
  cacheWrite?: number | undefined;
  /** Total prompt size in tokens (input + cacheRead + cacheWrite) when the
   * provider report allows deriving it. Consumers measuring CONTEXT SIZE
   * (compaction pressure, window utilization) must use this — `input` alone
   * misses the cached bulk of a warm prompt. */
  promptTokens?: number | undefined;
  costUSD?: number | undefined;
  /** Number of prompt-cache breakpoints the request placed (Anthropic inline
   * cache_control). Telemetry only; undefined for providers that do not place
   * inline markers (OpenAI/Gemini implicit caching). */
  cacheBreakpoints?: number | undefined;
}

type TextDelta = { type: "text"; text: string };
type ReasoningDelta = { type: "reasoning"; text: string };
type ToolInputJsonDelta = {
  type: "tool_input_json";
  toolCallId: string;
  partialJson: string;
  /** Tool name as announced at block open, when the provider adapter knows
   * it — consumers shape per-tool input previews before the call seals. */
  toolName?: string | undefined;
};
export type MessageDelta = TextDelta | ReasoningDelta | ToolInputJsonDelta;

export interface ImageAttachment {
  mediaType: string;
  /** Inline bytes for live/local events. History wire payloads may offload
   * larger payloads to the server-side media store and leave this empty while
   * carrying `mediaId` for on-demand fetch instead. */
  base64: string;
  /** Server-side media-store id for lazily fetched history attachments. */
  mediaId?: string | undefined;
  /** Original file name — providers carrying document parts label them. */
  fileName?: string | undefined;
  /** UI-only image: rendered inline for the user but never sent to the model
   * (e.g. a generated image — the model can read_image the saved file when it
   * needs to inspect its own output). */
  displayOnly?: boolean | undefined;
}

export interface AudioAttachment {
  mediaType: string;
  base64: string;
}

/** A file the user uploaded with a prompt, after it was written to disk. */
export interface SavedUpload {
  name: string;
  /** Path relative to the session cwd. */
  path: string;
  mediaType?: string | undefined;
  bytes: number;
}

/** Raw file payload accepted by `prompt/send` / `Session.prompt`. */
export interface PromptFile {
  name: string;
  mediaType?: string | undefined;
  base64: string;
}

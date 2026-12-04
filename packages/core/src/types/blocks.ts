import type { ProviderFailureKind } from "../providers/failure.js";
import type { CustomSearchTemplate, WebSearchProvider } from "./config.js";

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
  mcpServer?: string;
  mcpToolName?: string;
  pluginName?: string;
}

export type ToolErrorCode =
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
  isError?: boolean;
  error?: ToolErrorInfo;
  artifactRef?: string;
  /** Tool (function) name — providers whose wire format keys responses by
   * function name (e.g. Gemini functionResponse.name) need this, since the
   * call id alone does not identify the function. */
  name?: string;
}

/** Extended-thinking / chain-of-thought text (Anthropic thinking, Gemini
 * thought parts, etc.). Persisted on the assistant `message` for replay and
 * export; stripped when rebuilding provider messages so it is not re-sent. */
export interface ReasoningBlock {
  type: "reasoning";
  text: string;
  /** Provider-issued signature over this thinking block (Anthropic). Required
   * to replay the block on later turns once tool results follow. */
  signature?: string;
  /** Provider item id for OpenAI Responses reasoning items; required to replay
   * encrypted reasoning on later stateless turns. */
  id?: string;
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock | ReasoningBlock;

/** Plan step progress.
 * Abandoned work is omitted from the next `plan` update, not kept as a status.
 * Stuck work: ask the user (or `goal_status: blocked` inside a goal loop). */
export type PlanStepStatus = "pending" | "in_progress" | "completed";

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
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  costUSD?: number;
  /** Number of prompt-cache breakpoints the request placed (Anthropic inline
   * cache_control). Telemetry only; undefined for providers that do not place
   * inline markers (OpenAI/Gemini implicit caching). */
  cacheBreakpoints?: number;
}

export type TextDelta = { type: "text"; text: string };
export type ReasoningDelta = { type: "reasoning"; text: string };
export type ToolInputJsonDelta = { type: "tool_input_json"; toolCallId: string; partialJson: string };
export type MessageDelta = TextDelta | ReasoningDelta | ToolInputJsonDelta;

export interface ImageAttachment {
  mediaType: string;
  base64: string;
  /** Original file name — providers carrying document parts label them. */
  fileName?: string;
  /** UI-only image: rendered inline for the user but never sent to the model
   * (e.g. a generated image — the model can read_image the saved file when it
   * needs to inspect its own output). */
  displayOnly?: boolean;
}

/** A file the user uploaded with a prompt, after it was written to disk. */
export interface SavedUpload {
  name: string;
 /** Path relative to the session cwd. */
  path: string;
  mediaType?: string;
  bytes: number;
}

/** Raw file payload accepted by `prompt/send` / `Session.prompt`. */
export interface PromptFile {
  name: string;
  mediaType?: string;
  base64: string;
}

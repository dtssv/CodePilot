// Headless protocol types — aligned with the headless protocol and
// packages/core/src/types.ts. We redeclare the subset we touch here so the
// VSCode extension has zero runtime dependency on @codepilot/core (it only
// needs to speak NDJSON JSON-RPC).

export type PermissionMode = "ask" | "auto-edit" | "yolo";
export type PermissionDecision = "allow" | "deny" | "always";

/** Collaboration mode (chat/plan/agent collaboration modes). */
export type AgentMode = "chat" | "plan" | "agent";
export const AGENT_MODES: AgentMode[] = ["chat", "plan", "agent"];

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

export interface ToolResultBlock {
  type: "tool_result";
  toolCallId: string;
  content: string;
  isError?: boolean;
  artifactRef?: string;
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock;

export interface PlanStep {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "completed";
}

export interface UsageInfo {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  costUSD?: number;
}

export type MessageDelta = { type: "text"; text: string } | { type: "tool_input_json"; toolCallId: string; partialJson: string };

export type Event =
  | {
      type: "message";
      id: string;
      role: "user" | "assistant";
      content: ContentBlock[];
      model?: string;
    }
  | {
      type: "message_delta";
      messageId: string;
      delta: MessageDelta;
    }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | {
      type: "tool_result";
      toolCallId: string;
      name: string;
      content: string;
      isError?: boolean;
      artifactRef?: string;
    }
  | { type: "plan"; steps: PlanStep[] }
  | { type: "usage"; usage: UsageInfo }
  | { type: "compaction"; summary: string; kind?: "summary" | "micro-fold" }
  | {
      type: "status";
      status: "idle" | "running" | "waiting_permission" | "compacting";
    }
  | { type: "error"; message: string; recoverable: boolean }
  | { type: "mode"; mode: AgentMode };

/** Server -> client `event` notification payload. */
export interface ServerEvent {
  sessionId: string;
  event: Event;
}

/** Server -> client `permission/request` request payload. */
export interface PermissionRequestParams {
  sessionId: string;
  requestId: string;
  toolName: string;
  input: unknown;
  reason: string;
  sandboxExpand?: { path: string };
  preview?: string;
  pluginName?: string;
}

/** Server -> client `session/usage` notification payload. */
export interface SessionUsageNotification {
  sessionId: string;
  usage: UsageInfo;
}

/* ---------- Structured questions (ask_user_question / plan_done) ---------- */

/** A single structured question (mirrors core `QuestionSpec`). */
export interface QuestionSpec {
  id: string;
  header?: string;
  question: string;
  options?: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
}

/** Answers keyed by question id: option label(s) or free text. */
export type QuestionAnswers = Record<string, string | string[]>;

/** Server -> client `question/request` request payload. */
export interface QuestionRequestParams {
  sessionId: string;
  requestId: string;
  questions: QuestionSpec[];
  source?: { kind: "mcp"; server: string };
}

export interface QuestionRespondParams {
  requestId: string;
  answers: QuestionAnswers;
}

/** Capabilities returned by `initialize`. */
export interface ServerCapabilities {
  tools: string[];
  providers: string[];
  /** Supported collaboration modes (subset of {@link AgentMode}). */
  modes?: AgentMode[];
}

export interface InitializeResult {
  protocolVersion: number;
  capabilities: ServerCapabilities;
}

/* ---------- JSON-RPC envelopes ---------- */

export interface JsonRpcRequest<P = unknown> {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: P;
}

export interface JsonRpcNotification<P = unknown> {
  jsonrpc: "2.0";
  method: string;
  params?: P;
}

export interface JsonRpcSuccess<R = unknown> {
  jsonrpc: "2.0";
  id: number | string;
  result: R;
}

export interface JsonRpcError {
  jsonrpc: "2.0";
  id: number | string | null;
  error: { code: number; message: string; data?: unknown };
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcSuccess | JsonRpcError;

/* ---------- Client params (subset we actually use) ---------- */

export interface InitializeParams {
  protocolVersion: number;
  cwd: string;
  permissionMode: PermissionMode;
  clientInfo: { name: string; version: string };
}

export interface SessionNewParams {
  cwd?: string;
  model?: string;
  systemPromptExtra?: string;
  /** Initial collaboration mode. Defaults to `agent`. */
  agentMode?: AgentMode;
}

export interface SessionSetModeParams {
  sessionId: string;
  mode: AgentMode;
}

export interface PromptSendParams {
  sessionId: string;
  text: string;
  images?: Array<{ mediaType: string; base64: string }>;
}

export interface PromptCancelParams {
  sessionId: string;
}

export interface PermissionRespondParams {
  requestId: string;
  decision: PermissionDecision;
  /** Decline-with-feedback: on a `"deny"`, an optional correction message the
   * model sees as the tool result instead of a canned "permission denied".
   * Ignored for allow/always. Sent by the embedded web UI's PermissionCard. */
  feedback?: string;
}

export interface SessionResumeParams {
  sessionId: string;
}

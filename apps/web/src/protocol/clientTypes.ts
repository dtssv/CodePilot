import type { Event, PermissionMode, PermissionProfile, ProviderName, QuestionSpec, ReasoningEffortChoice, SandboxEscalationScope } from "@codepilot/core";
import type { CopilotAuthSnapshot, DiagnosticsRequestParams, DiagnosticsRequestResult, InitializeResult } from "@codepilot/protocol";

/** Re-exported so settings code can type the poll result without importing the
 * protocol package directly. */
export type { CopilotAuthSnapshot };
import type { RpcTransport } from "@codepilot/protocol/rpc";
import type { WireClient } from "@codepilot/protocol/wire-client";

/** OS sandbox enforcement status reported by the server. */
export interface SandboxStatusInfo {
  mode: "off" | "workspace-write" | "read-only";
  unavailable: boolean;
  backend: string;
  enforcement: "full" | "partial" | "unavailable";
  missing: string[];
  readModel?: "strict" | "open" | "legacy";
  network?: {
    mode: "off" | "full" | "proxy";
    enforcement?: "enforced" | "best-effort" | "unavailable";
    defaulted?: boolean;
    allowCount: number;
    reason?: string;
  };
  reason?: { backend: string; platform: string; hint: string };
}

export interface PendingPermission {
  requestId: string;
  sessionId: string;
  toolName: string;
  input: unknown;
  reason: string;
  /** Out-of-sandbox write: allow adds this folder; project/global Always also persist. */
  sandboxExpand?: { path: string };
  sandboxEscalation?: true;
  /** Concrete fence an escalation retry widens (network hosts / host reads / write paths). */
  sandboxEscalationScope?: SandboxEscalationScope;
  /** Live-disk before/after preview for write/edit/apply_patch. */
  preview?: string;
  /** Domain-gated network call: "Always" grants `rule` (this host) for the
   * session; project and global Always also persist it. */
  networkDomain?: {
    host: string;
    hosts: string[];
    kind: "fetch" | "search" | "bash";
    rule: string;
  };
  /** Server-computed "always" grant shape: exactly the rules the grant
   * records, or absent when no always-grant can settle this ask (hard floor,
   * invisible-payload execution) — the buttons must not render then. */
  alwaysProposal?: {
    rules: string[];
    exact?: boolean;
    triggers?: string[];
    why?: string;
  };
  /** Decision-time permission/sandbox posture shared across clients. */
  profile?: PermissionProfile;
  /** Server-computed deciding cause (rule/floor/boundary + rule scope) —
   * rendered through the shared ui-kit explanation line so every client
   * phrases the trigger identically. */
  provenance?: import("@codepilot/core").PolicyProvenance;
  pluginName?: string;
}

/** Context-window usage report (mirrors core Session.contextReport). */
export interface ContextReport {
  /** Event-log-only token total (back-compat). */
  totalTokens: number;
  /** Full per-turn send estimate: event log + system prompt + skills + tool/MCP
   * schemas. The schemas + system prompt ride every request but live outside
   * the event log, so this exceeds `totalTokens` and drives the gauge. */
  sentTokens?: number;
  /** Provider-reported prompt size from the last request (0 until the first
   * response). Most accurate numerator when > 0. */
  providerInputTokens?: number;
  window: number;
  triggerThreshold: number;
  triggerFraction: number;
  usagePercent: number;
  autoCompactEnabled: boolean;
  byEventType: { type: string; tokens: number; count: number }[];
  byCategory?: { category: string; tokens: number; isDeferred?: boolean }[];
  nativeCompaction?: { coversMessages: number; coveredTokens?: number; itemsTokens?: number };
  topFileReads: { path: string; reads: number; tokens: number }[];
  duplicateReads: { path: string; reads: number }[];
}

export interface PendingQuestion {
  requestId: string;
  sessionId: string;
  questions: QuestionSpec[];
  source?: { kind: "mcp"; server: string };
}

export interface ClientCallbacks {
  onEvent(sessionId: string, event: Event): void;
  onPermission(req: PendingPermission): void;
  onQuestion(req: PendingQuestion): void;
  /** Another client following the session answered this request. */
  onPromptResolved?(kind: "permission" | "question", requestId: string): void;
  /** Transport went away — the UI should offer to reconnect. */
  onClose(reason?: string): void;
  /** Automatic reconnect succeeded after a transport drop. */
  onReconnected?(init: InitializeResult): void;
  /** Automatic reconnect is being attempted. */
  onReconnecting?(attempt: number, delayMs: number): void;
  /** A watched workspace directory changed on disk (debounced). */
  onWorkspaceChanged?(params: WorkspaceChangedParams): void;
  /** MCP OAuth: open / show this authorization URL (loopback callback pending). */
  onMcpOauthRequired?(params: { name: string; url: string }): void;
  /** The server's `diagnostics` tool asks the host for LSP diagnostics. A host
   * with a language server returns them inline; a browser with none should
   * return `{ unavailable: true }`. When this callback is absent the client
   * replies `unavailable` so the tool falls back to its "use bash" guidance. */
  onDiagnosticsRequest?(params: DiagnosticsRequestParams): Promise<DiagnosticsRequestResult>;
}

export interface WorkspaceChangedParams {
  path: string;
  kinds: Array<"rename" | "change">;
  /** Set when the server-side watcher failed; fall back to polling. */
  error?: string;
}

export interface ConnectOptions {
  /** `ws://host:port/rpc` — the token is appended from `token`. */
  url: string;
  token?: string;
  /** Optional until the user opens a workspace folder. */
  cwd?: string;
  permissionMode?: PermissionMode;
  /**
   * Re-read the live endpoint (url + token) when a redial fails. A daemon that
   * was restarted mints a fresh token, so retrying the old one fails auth
   * forever; hosts that can read the discovery file (desktop) supply this.
   */
  rediscover?: RediscoverEndpoint;
}

/** Returns the current daemon endpoint, or null when nothing can be re-read. */
export type RediscoverEndpoint = () => Promise<{
  url: string;
  token?: string;
} | null>;

export type ModelModality = "text" | "image" | "audio" | "video";

export interface ModelCapabilities {
  /** Provider-reported ceiling when `/models` returns it; otherwise omitted. */
  contextWindowMax?: number;
  contextWindow?: number;
  modalities: ModelModality[];
  maxOutputTokens?: number;
  /** When set, overrides id heuristics for the thinking-effort UI. */
  reasoningEffortChoices?: ReasoningEffortChoice[];
}

export interface RemoteModelInfo {
  id: string;
  contextWindowMax?: number;
  modalities?: ModelModality[];
  maxOutputTokens?: number;
}

/** Writable provider preset for `config/upsertProvider`. */
export interface ConfigProviderPreset {
  provider: ProviderName;
  displayName?: string;
  baseURL?: string;
  apiKey?: string;
  model?: string;
  smallModel?: string;
  models?: string[];
  apiStyle?: "chat" | "responses";
  bedrockApi?: "openai" | "messages";
  headers?: Record<string, string>;
  modelCapabilities?: Record<string, ModelCapabilities>;
}

/** Redacted preset returned by `config/get` (no full apiKey). */
export interface ConfigProviderRedacted {
  provider: ProviderName;
  displayName?: string;
  baseURL?: string;
  hasApiKey: boolean;
  apiKeyHint?: string;
  model?: string;
  smallModel?: string;
  models?: string[];
  apiStyle?: "chat" | "responses";
  bedrockApi?: "openai" | "messages";
  headers?: Record<string, string>;
  modelCapabilities?: Record<string, ModelCapabilities>;
}

export interface SelectableModelInfo {
  id: string;
  providerId: string;
  providerLabel: string;
  model: string;
  kind: "chat" | "small";
}

export interface ProviderTemplateInfo {
  id: string;
  displayName: string;
  provider: ProviderName;
  baseURL?: string;
  models?: string[];
  smallModel?: string;
  apiStyle?: "chat" | "responses";
  bedrockApi?: "openai" | "messages";
  description?: string;
  requiresBaseURL?: boolean;
}

/** HTTP template for a `custom` web_search backend. */
export interface CustomSearchTemplateInfo {
  method?: "GET" | "POST";
  url: string;
  headers?: Record<string, string>;
  body?: string;
  resultsPath?: string;
  fields?: { title?: string; url?: string; snippet?: string };
}

/** One ready-made search engine from the catalog. */
export interface SearchEngineInfo {
  id: string;
  displayName: string;
  description?: string;
  signupUrl?: string;
  needsKey?: boolean;
  keyEnvVar?: string;
  template: CustomSearchTemplateInfo;
}

export interface ConfigSnapshot {
  active: {
    provider?: string;
    model?: string;
    smallModel?: string;
    baseURL?: string;
    providerId?: string;
    hasApiKey: boolean;
    apiKeyHint?: string;
    onboardedAt?: string;
  };
  providers: Record<string, ConfigProviderRedacted>;
  selectableModels: SelectableModelInfo[];
  templates: ProviderTemplateInfo[];
  imageGen?: {
    baseURL?: string;
    model?: string;
    enabled: boolean;
    hasApiKey: boolean;
  };
  webSearch?: {
    provider?: string;
    hasApiKey: boolean;
    customUrl?: string;
    engineId?: string;
    custom?: CustomSearchTemplateInfo;
    env?: Record<string, string>;
    engines: SearchEngineInfo[];
  };
  sandbox?: SandboxStatusInfo;
  permissionMode?: PermissionMode;
  browser: {
    enabled: boolean;
    backend: "auto" | "playwright" | "desktop";
    headless: boolean;
    profile: "isolated" | "persistent";
    allowLocal: boolean;
    tunnel: boolean;
    openLinksIn: "system" | "browser";
    extensions: string[];
  };
}

export interface SessionOptions {
  cwd?: string;
  permissionMode?: PermissionMode;
  /** Reported to the server as `clientInfo.name`. */
  clientName?: string;
  /** Consulted between failed redials; see {@link ConnectOptions.rediscover}. */
  rediscover?: RediscoverEndpoint;
}

/** A live transport plus the hooks the client needs to manage it. */
export interface OpenedTransport {
  transport: RpcTransport;
  close(): void;
  onClose(listener: () => void): void;
}

/** Opens a fresh transport; called again for every automatic reconnect. */
export type TransportOpener = () => Promise<OpenedTransport>;

/** Minimal RPC surface used by split `client*.ts` method modules. */
export interface ClientRpcHost {
  call<R>(method: string, params?: unknown): Promise<R>;
  /** Typed facade over the same transport: one method per server registration,
   * generated from `server.ts`. New code uses this; `call` remains for dynamic
   * method names the static facade cannot express. */
  wire: WireClient;
}

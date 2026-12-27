// GitHub Copilot provider.
// Auth: exchange a GitHub token (env GITHUB_TOKEN) for a short-lived Copilot
// API token via https://api.github.com/copilot_internal/v2/token, then call
// https://api.githubcopilot.com/chat/completions (OpenAI-compatible streaming).

import type { OpenAIProviderOptions } from "./openai.js";
import { OpenAIProvider } from "./openai.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";

export interface CopilotProviderOptions {
  githubToken?: string | undefined;
  defaultModel?: string | undefined;
  smallModel?: string | undefined;
  maxRetries?: number | undefined;
  baseDelayMs?: number | undefined;
  maxDelayMs?: number | undefined;
  abortOnDelayMs?: number | undefined /** Idle watchdog forwarded to the inner OpenAI-compatible stream. */;
  streamIdleTimeoutMs?: number | undefined;
}

const COPILOT_TOKEN_URL = "https://api.github.com/copilot_internal/v2/token";
export const COPILOT_BASE_URL = "https://api.githubcopilot.com";

/** The gateway rejects a bare Bearer token ("missing Editor-Version header for
 * IDE auth"), so every request must identify as an IDE client. These are the
 * minimum headers that satisfy it. */
export const COPILOT_HEADERS: Record<string, string> = {
  "editor-version": "vscode/1.99.3",
  "copilot-integration-id": "vscode-chat",
  "user-agent": "GitHubCopilotChat/0.26.7",
};

interface CachedToken {
  token: string;
  expiresAt: number;
}

/** Exchange a GitHub token for a Copilot API token. */
export async function exchangeCopilotToken(githubToken: string, now = Date.now()): Promise<CachedToken> {
  const res = await fetch(COPILOT_TOKEN_URL, {
    method: "GET",
    headers: {
      authorization: `token ${githubToken}`,
      accept: "application/json",
      "user-agent": "codepilot",
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Copilot token exchange failed: ${res.status} ${text.slice(0, 200)}`);
  }
  const data = (await res.json()) as {
    token?: string | undefined;
    expires_at?: number | undefined;
  };
  if (!data.token) throw new Error("Copilot token exchange: missing token in response");
  return {
    token: data.token,
    expiresAt: typeof data.expires_at === "number" ? data.expires_at * 1000 : now + 25 * 60 * 1000,
  };
}

export class CopilotProvider implements ChatProvider {
  readonly name = "copilot";
  readonly defaultModel: string;
  readonly smallModel: string;
  readonly maxRetries: number;
  private readonly githubToken: string;
  private readonly retryOpts: {
    maxRetries?: number | undefined;
    baseDelayMs?: number | undefined;
    maxDelayMs?: number | undefined;
    abortOnDelayMs?: number | undefined;
  };
  private readonly streamIdleTimeoutMs: number | undefined;
  private cached: CachedToken | null = null;
  private inflight: Promise<CachedToken> | null = null;

  constructor(opts: CopilotProviderOptions = {}) {
    const tok = opts.githubToken ?? process.env.GITHUB_TOKEN;
    if (!tok) {
      throw new Error("CopilotProvider: missing GitHub token. Pass `githubToken` or set GITHUB_TOKEN.");
    }
    this.githubToken = tok;
    this.defaultModel = opts.defaultModel ?? "gpt-4o";
    this.smallModel = opts.smallModel ?? "gpt-4o-mini";
    this.retryOpts = {
      maxRetries: opts.maxRetries,
      baseDelayMs: opts.baseDelayMs,
      maxDelayMs: opts.maxDelayMs,
      abortOnDelayMs: opts.abortOnDelayMs,
    };
    this.maxRetries = opts.maxRetries ?? 8;
    // undefined here = the inner provider applies its own default — copilot
    // only overrides when the user configured a value explicitly.
    this.streamIdleTimeoutMs = opts.streamIdleTimeoutMs === 0 ? 0 : opts.streamIdleTimeoutMs;
  }

  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    const token = await this.getToken();
    const providerOpts: OpenAIProviderOptions = {
      apiKey: token,
      baseURL: COPILOT_BASE_URL,
      defaultModel: this.defaultModel,
      smallModel: this.smallModel,
      appendV1: false,
      headers: COPILOT_HEADERS,
      maxRetries: this.retryOpts.maxRetries,
      baseDelayMs: this.retryOpts.baseDelayMs,
      maxDelayMs: this.retryOpts.maxDelayMs,
      abortOnDelayMs: this.retryOpts.abortOnDelayMs,
      streamIdleTimeoutMs: this.streamIdleTimeoutMs,
    };
    const inner = new OpenAIProvider(providerOpts);
    // Forward all events.
    for await (const ev of inner.stream({ ...opts, model: opts.model })) {
      yield ev;
    }
  }

  private async getToken(): Promise<string> {
    const now = Date.now();
    if (this.cached && this.cached.expiresAt - 60_000 > now) {
      return this.cached.token;
    }

    if (this.inflight) {
      const t = await this.inflight;
      return t.token;
    }
    this.inflight = (async () => {
      this.cached = await exchangeCopilotToken(this.githubToken, now);
      return this.cached;
    })();
    try {
      const t = await this.inflight;
      return t.token;
    } finally {
      this.inflight = null;
    }
  }
}

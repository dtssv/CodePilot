// FallbackProvider: an ordered chain of ChatProviders with automatic failover.
// If the primary stream fails BEFORE any content is produced (rate limit, auth,
// outage) the request retries on the next provider; once real content streams we
// stay put (switching mid-stream would corrupt tool-call framing).

import type { ChatProvider, CountTokensOptions, CountTokensResult, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { ProviderFailureKind } from "./failure.js";
import { formatProviderError } from "./failure.js";
import { classifyFailover, shouldCascadeFailover, type QuotaFailoverPolicy } from "./transientError.js";

/** Back-compat predicate: whether an error would cascade to the next provider
 * under the default policy (quota does NOT cascade by default). Retained for
 * callers that want a boolean; the chain itself uses the structured classifier
 * so it can also honour a configured quota policy. */
export function isFailoverError(message: string, onQuota: QuotaFailoverPolicy = "fail"): boolean {
  return shouldCascadeFailover(classifyFailover(message), onQuota);
}

/** Failover routing for a stream error. Message classification stays primary
 * because it distinguishes auth/quota/rate-limit; structured provider metadata
 * is used when the message is otherwise unclassifiable. */
function shouldCascadeProviderError(message: string, failureKind: string | undefined, onQuota: QuotaFailoverPolicy = "fail"): boolean {
  const classified = classifyFailover(message);
  if (classified !== "other") return shouldCascadeFailover(classified, onQuota);
  return failureKind === "transient";
}

export class FallbackProvider implements ChatProvider {
  readonly name: string;
  readonly defaultModel: string;
  readonly smallModel: string;
  readonly maxRetries?: number | undefined;
  private readonly onQuota: QuotaFailoverPolicy;

  constructor(
    private readonly chain: ChatProvider[],
    private readonly onFailover?: (from: string, to: string, reason: string, kind: string) => void,
    onQuota: QuotaFailoverPolicy = "fail",
  ) {
    if (chain.length === 0) throw new Error("FallbackProvider needs at least one provider");
    this.name = chain.map((p) => p.name).join(">");
    this.defaultModel = chain[0]!.defaultModel;
    this.smallModel = chain[0]!.smallModel;
    this.maxRetries = chain[0]!.maxRetries;
    this.onQuota = onQuota;
  }

  describeConfiguration(): Record<string, unknown> {
    return {
      provider: "fallback",
      onQuota: this.onQuota,
      chain: this.chain.map(
        (provider) =>
          provider.describeConfiguration?.() ?? {
            provider: provider.name,
            defaultModel: provider.defaultModel,
            smallModel: provider.smallModel,
          },
      ),
    };
  }

  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    let lastError = "no providers configured";
    let lastRetryAfterMs: number | undefined;
    let lastFailureKind: ProviderFailureKind | undefined;
    for (let i = 0; i < this.chain.length; i++) {
      const provider = this.chain[i]!;
      let producedContent = false;
      let failed: string | null = null;
      let failedKind: string | undefined;
      try {
        // A failover is usually a different provider family whose models have
        // different names — re-target the request to that provider's default
        // model instead of replaying the primary's model id verbatim.
        const attemptOpts: StreamChatOptions = i === 0 ? opts : { ...opts, model: provider.defaultModel };
        for await (const ev of provider.stream(attemptOpts)) {
          if (ev.kind === "error") {
            // Only a pre-content error can cascade; once a provider has streamed
            // real content we stay on it (switching mid-stream corrupts framing).
            if (!producedContent && shouldCascadeProviderError(ev.message, ev.failureKind, this.onQuota)) {
              failed = ev.message;
              failedKind = ev.failureKind;
              lastFailureKind = ev.failureKind;
              lastRetryAfterMs = ev.retryAfterMs;
              break;
            }
            yield ev;
            continue;
          }
          if (ev.kind === "text_delta" || ev.kind === "tool_call" || ev.kind === "tool_input_delta") {
            producedContent = true;
          }
          yield ev;
        }
      } catch (err) {
        if (!producedContent) {
          failed = formatProviderError(err);
        } else {
          yield { kind: "error", message: formatProviderError(err) };
        }
      }
      if (failed === null) return; // completed normally
      lastError = failed;
      const next = this.chain[i + 1];
      if (!next) break;
      const kind = classifyFailover(failed);
      if (!shouldCascadeProviderError(failed, failedKind, this.onQuota)) {
        // Deterministic errors (auth, invalid request) and — by default —
        // quota do not cascade: a backup would fail identically or is
        // account-scoped, so burning the rest of the chain helps nothing.
        break;
      }
      this.onFailover?.(provider.name, next.name, failed, kind);
      // Surface the switch to the caller as an observational stream event so a
      // host can show which provider served the turn and why it changed.
      yield {
        kind: "provider_failover",
        from: provider.name,
        to: next.name,
        reason: failed,
        failureKind: kind,
        model: next.defaultModel,
        requestedModel: opts.model,
        actualModel: next.defaultModel,
      };
      // Loop continues with the next provider.
    }
    yield {
      kind: "error",
      message: `all providers failed; last error: ${lastError}`,
      ...(lastRetryAfterMs !== undefined ? { retryAfterMs: lastRetryAfterMs } : {}),
      ...(lastFailureKind !== undefined ? { failureKind: lastFailureKind } : {}),
    };
  }

  /** Delegate an exact token count to the primary provider when it supports it
   * (precise counting is an opt-in, non-failover path). */
  async countTokens(opts: CountTokensOptions): Promise<CountTokensResult> {
    const primary = this.chain[0]!;
    if (typeof primary.countTokens !== "function") {
      throw new Error("primary provider does not support count_tokens");
    }
    return primary.countTokens(opts);
  }
}

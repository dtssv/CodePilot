// Provider-native compaction window adoption and compatibility checks.
// The provider's compaction item is opaque and valid only on the endpoint
// that minted it; the session stores it in memory under a producer identity
// and splices it as the stable prefix on later turns until invalidated.

import { createHash } from "node:crypto";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event } from "@codepilot/contracts/events.js";
import {
  applyNativeCompactionMechanismOverrides,
  configNativeCompactionMechanisms,
  providerNativeCompactionMechanisms,
  type NativeCompactionMechanisms,
} from "@codepilot/providers/activeProvider.js";
import type { CompactionState } from "./compactionState.js";

export interface NativeCompactionWindow {
  coversMessages: number;
  items: unknown[];
  identity: string;
}

export type NativeCompactionItemRejection = "invalid-coverage" | "invalid-item";

export type NativeCompactionAdoption =
  | { ok: true; window: NativeCompactionWindow }
  | { ok: false; reason: NativeCompactionItemRejection };

interface NativePolicyHost {
  config: Pick<
    CodepilotConfig,
    "nativeCompaction" | "nativeCompactionMechanisms" | "provider" | "apiStyle" | "fallbacks" | "baseURL" | "bedrockApi"
  >;
  providerOverride?: Pick<ChatProvider, "name" | "describeConfiguration" | "compactContext"> | undefined;
  compactionState?: CompactionState | undefined;
  model?: string | undefined;
}

/** Effective native-compaction mechanisms after wire support, explicit config
 * overrides, and session-learned rejections for the active producer identity. */
export function nativeCompactionMechanisms(host: NativePolicyHost): NativeCompactionMechanisms {
  if (host.config.nativeCompaction !== true) return { trigger: false, endpoint: false };
  const base = host.providerOverride
    ? providerNativeCompactionMechanisms(host.providerOverride)
    : configNativeCompactionMechanisms(host.config);
  let support = applyNativeCompactionMechanismOverrides(base, host.config.nativeCompactionMechanisms);
  if (host.compactionState && host.model) {
    const identity = nativeCompactionIdentity({
      config: host.config,
      model: host.model,
      ...(host.providerOverride ? { providerOverride: host.providerOverride } : {}),
    });
    if (support.trigger && host.compactionState.nativeMechanismDisabled(identity, "trigger")) {
      support = { ...support, trigger: false };
    }
    if (support.endpoint && host.compactionState.nativeMechanismDisabled(identity, "endpoint")) {
      support = { ...support, endpoint: false };
    }
  }
  return support;
}

/** True when provider-native compaction owns regular requests through the
 * per-request trigger (`context_management`). */
export function nativeCompactionTriggerActive(host: NativePolicyHost): boolean {
  return nativeCompactionMechanisms(host).trigger;
}

/** True when the session opted into native compaction and at least one
 * mechanism can actually bind it; unsupported providers keep local compaction
 * enabled. */
export function nativeCompactionActive(host: NativePolicyHost): boolean {
  const mechanisms = nativeCompactionMechanisms(host);
  return mechanisms.trigger || mechanisms.endpoint;
}

interface NativeIdentityHost {
  config: Pick<CodepilotConfig, "provider" | "apiStyle" | "baseURL" | "bedrockApi">;
  model: string;
  providerOverride?: Pick<ChatProvider, "name" | "describeConfiguration"> | undefined;
}

/** Identity of the mutable request context an opaque compaction window is
 * bound to. A change in model, provider, dialect, or endpoint invalidates it. */
export function nativeCompactionIdentity(host: NativeIdentityHost): string {
  const override = host.providerOverride;
  if (override) {
    const cfg = override.describeConfiguration?.() ?? {};
    return JSON.stringify({
      provider: override.name,
      apiStyle: typeof cfg.apiStyle === "string" ? cfg.apiStyle : "",
      baseURL: typeof cfg.baseURL === "string" ? cfg.baseURL : "",
      model: host.model,
    });
  }
  return JSON.stringify({
    provider: host.config.provider ?? "anthropic",
    apiStyle: host.config.apiStyle ?? "",
    bedrockApi: host.config.bedrockApi ?? "",
    baseURL: host.config.baseURL ?? "",
    model: host.model,
  });
}

/** Validate a provider compaction item and derive the replacement window.
 * Supports the Responses opaque item (`type: "compaction"` + encrypted body)
 * and the legacy replacement-list shape (`item.messages`) for compatible
 * gateways. */
export function nativeCompactionWindowFromItem(
  item: Record<string, unknown>,
  coverage: number,
  identity: string,
  retainedItems: readonly unknown[] = [],
): NativeCompactionAdoption {
  if (!Number.isFinite(coverage) || coverage <= 0 || Math.floor(coverage) !== coverage) {
    return { ok: false, reason: "invalid-coverage" };
  }
  let items: unknown[] | undefined;
  if (typeof item.encrypted_content === "string" && item.encrypted_content.trim().length > 0 && item.type === "compaction") {
    // Preserve the compacted checkpoint first, then the newest user-authored
    // messages retained client-side so exact task wording survives compaction.
    items = retainedItems.length > 0 ? [item, ...retainedItems] : [item];
  } else if (Array.isArray(item.messages) && item.messages.length > 0) {
    items = item.messages;
  }
  if (!items) return { ok: false, reason: "invalid-item" };
  return { ok: true, window: { coversMessages: coverage, items, identity } };
}

/** Adopt a validated window on the session compaction state. */
export function adoptNativeCompactionWindow(
  compactionState: CompactionState,
  item: Record<string, unknown>,
  coverage: number,
  identity: string,
  retainedItems: readonly unknown[] = [],
): NativeCompactionAdoption {
  const result = nativeCompactionWindowFromItem(item, coverage, identity, retainedItems);
  if (result.ok) compactionState.setNativeWindow(result.window);
  return result;
}

/** Return the active window when it matches the current producer identity;
 * a stale window is cleared so another model/endpoint never receives it. */
export function currentNativeCompactionWindow(
  compactionState: CompactionState,
  identity: string,
): NativeCompactionWindow | undefined {
  const window = compactionState.nativeWindow();
  if (!window) return undefined;
  if (window.identity !== identity) {
    compactionState.setNativeWindow(null);
    return undefined;
  }
  return window;
}

/** Stable digest persisted in `native_compaction` rows instead of the raw
 * identity (which may contain endpoints/gateway URLs). */
export function nativeCompactionIdentityHash(identity: string): string {
  return createHash("sha256").update(identity).digest("hex");
}

/** Durable adoption/clear row for the active window state. */
export function nativeCompactionWindowEvent(args: {
  window: NativeCompactionWindow | null;
  identity: string;
  model?: string | undefined;
  provider?: string | undefined;
}): Extract<Event, { type: "native_compaction" }> {
  const identityHash = nativeCompactionIdentityHash(args.identity);
  if (!args.window) return { type: "native_compaction", action: "clear", identityHash };
  return {
    type: "native_compaction",
    action: "adopt",
    items: args.window.items,
    coversMessages: args.window.coversMessages,
    identityHash,
    ...(args.model ? { model: args.model } : {}),
    ...(args.provider ? { provider: args.provider } : {}),
  };
}

/** Reconstruct the active native window from the append-only log. Local
 * transcript rewrites and model switches after an adoption invalidate it;
 * a producer identity mismatch drops it so another endpoint never receives it. */
export function restoreNativeCompactionWindow(persisted: readonly Event[], identity: string): NativeCompactionWindow | undefined {
  const expectedHash = nativeCompactionIdentityHash(identity);
  let active: NativeCompactionWindow | undefined;
  for (const event of persisted) {
    if (event.type === "native_compaction") {
      if (event.action === "clear" || event.identityHash !== expectedHash) {
        active = undefined;
        continue;
      }
      if (
        !Array.isArray(event.items) ||
        event.items.length === 0 ||
        typeof event.coversMessages !== "number" ||
        !Number.isInteger(event.coversMessages) ||
        event.coversMessages <= 0
      ) {
        active = undefined;
        continue;
      }
      active = { coversMessages: event.coversMessages, items: event.items, identity };
      continue;
    }
    if (
      event.type === "compaction" ||
      event.type === "token_budget_reset" ||
      event.type === "context_edit" ||
      event.type === "rewind" ||
      event.type === "model"
    ) {
      active = undefined;
    }
  }
  return active;
}

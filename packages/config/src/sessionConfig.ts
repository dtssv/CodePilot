/**
 * How a session's config is put together from the config files and what the
 * code creating the session passes in.
 */
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { SessionOptions } from "@codepilot/contracts/session.js";
import { mergePermissions } from "./internal.js";
import type { ConfigLayer } from "./load.js";

type Restrictions = { ask: string[]; deny: string[] };

const LAYER_SCOPES = {
  managed: "policy",
  user: "user",
  local: "project",
  repo: "project",
} as const;

function hasScope(name: string): name is keyof typeof LAYER_SCOPES {
  return Object.hasOwn(LAYER_SCOPES, name);
}

/** The caller's settings win, but `ask` and `deny` rules from the files stay:
 * they are the user's, and a caller that passes its own rules rarely knows it
 * would be dropping them. */
export function withCallerConfig<T extends CodepilotConfig>(files: T, caller: CodepilotConfig | undefined): T {
  const merged = { ...files, ...caller };
  if (!files.permissions || !caller?.permissions) return merged;
  const { ask, deny } = files.permissions;
  const own = mergePermissions({ ask, deny }, { ...caller.permissions });
  return { ...merged, permissions: { ...files.permissions, ...own } };
}

/** `ask` and `deny` rules that come from the caller alone. They hold for the
 * whole session, including after the files are read again. */
export function callerRestrictions(files: CodepilotConfig, caller: CodepilotConfig | undefined): Restrictions {
  const own = (effect: "ask" | "deny"): string[] => (caller?.permissions?.[effect] ?? []).filter((rule) => !files.permissions?.[effect]?.includes(rule));
  return { ask: own("ask"), deny: own("deny") };
}

export function withRestrictions<T extends CodepilotConfig>(config: T, extra: Restrictions | undefined): T {
  if (!extra || extra.ask.length + extra.deny.length === 0) return config;
  return {
    ...config,
    permissions: mergePermissions({ ...config.permissions }, extra),
  };
}

/** Rules by the layer that set them, highest precedence first. Rules from
 * plugins or the caller have no layer and stay unattributed. */
export function permissionRuleScopes(sources: ConfigLayer[]): NonNullable<SessionOptions["permissionRuleScopes"]> {
  const scopes: NonNullable<SessionOptions["permissionRuleScopes"]> = [];
  for (const { name, value } of [...sources].reverse()) {
    if (!hasScope(name)) continue;
    const { allow = [], ask = [], deny = [] } = value.permissions ?? {};
    if (allow.length + ask.length + deny.length === 0) continue;
    scopes.push({
      scope: LAYER_SCOPES[name],
      rules: { allow: [...allow], ask: [...ask], deny: [...deny] },
    });
  }
  return scopes;
}

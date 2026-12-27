// The permission rule book: the mutable rule state the engine matches against.
// Owns the config/session buckets and the escalation-grant list, the hot-edit
// mutation API, and the rule-added listener that unlocks pending prompts.
// The engine injects its policy-version bump so every mutation still
// invalidates replay caches exactly once — the store never versions itself.

import { parseCommand } from "./commandSafety.js";
import { bashAllowRule } from "./bashRules.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";

export type RuleEffect = "allow" | "ask" | "deny";

/** The three rule lists the engine evaluates. A narrower shape than
 * {@link PermissionRules} (which also carries the boundary policy + working
 * directories) so these always-present buckets don't drag the policy fields in. */
export interface RuleBuckets {
  allow: string[];
  ask: string[];
  deny: string[];
}

function configBuckets(config: Pick<CodepilotConfig, "permissions" | "autoApprove">): RuleBuckets {
  return {
    allow: [...(config.permissions?.allow ?? []), ...(config.autoApprove ?? [])],
    ask: [...(config.permissions?.ask ?? [])],
    deny: [...(config.permissions?.deny ?? [])],
  };
}

export class RuleStore {
  private configRules: RuleBuckets;
  /** Rules added at runtime via "always" decisions. Never persisted implicitly. */
  private sessionRules: RuleBuckets = { allow: [], ask: [], deny: [] };
  /** Session grants that cover `escalate_sandbox` bash calls. Separate from
   * {@link sessionRules}.allow so a normal `bash(npm *)` allow (or yolo) never
   * silently drops the jail — only an explicit "Always allow" on an escalation
   * prompt can match here. */
  private sessionEscalationAllows: string[] = [];
  /** Listener fired whenever a session rule is added (via an "always" grant or a
   * CRUD hot-load). Lets the owner re-evaluate in-flight permission prompts that
   * the new rule now covers — the pending-batch unlock. At most one listener. */
  private onRuleAdded?: ((rule: string, effect: RuleEffect) => void) | undefined;
  private readonly bump: () => void;

  constructor(config: Pick<CodepilotConfig, "permissions" | "autoApprove">, bump: () => void) {
    this.configRules = configBuckets(config);
    this.bump = bump;
  }

  /** Swap the config-file rules, keeping what was granted in this session. */
  replaceConfigRules(config: Pick<CodepilotConfig, "permissions" | "autoApprove">): void {
    this.configRules = configBuckets(config);
    this.bump();
  }

  private notify(rule: string, effect: RuleEffect): void {
    if (!this.onRuleAdded) return;
    try {
      this.onRuleAdded(rule, effect);
    } catch {
      /* a listener must never break rule bookkeeping */
    }
  }

  setOnRuleAdded(fn: ((rule: string, effect: RuleEffect) => void) | undefined): void {
    this.onRuleAdded = fn;
  }

  rules(): RuleBuckets {
    return {
      allow: [...this.sessionRules.allow, ...this.configRules.allow],
      ask: [...this.sessionRules.ask, ...this.configRules.ask],
      deny: [...this.sessionRules.deny, ...this.configRules.deny],
    };
  }

  /** Session-granted rules without the config-file rules the child process
   * reloads itself. Detached execution serializes this snapshot so a parent
   * restart or process boundary does not widen or drop the user's grants. */
  sessionRuleSnapshot(): RuleBuckets {
    return {
      allow: [...this.sessionRules.allow],
      ask: [...this.sessionRules.ask],
      deny: [...this.sessionRules.deny],
    };
  }

  /** The config-layer allow list, mutable only through {@link addConfigRule} —
   * exposed read-only for the override/fallback split in policy assembly. */
  configAllowSnapshot(): string[] {
    return [...this.configRules.allow];
  }

  /** The session-layer allow list, for the same override/fallback split. */
  sessionAllowSnapshot(): string[] {
    return [...this.sessionRules.allow];
  }

  /** Record an "always"-style decision as a narrowed session rule, so only
   * matching calls are auto-allowed this session. Never persisted; lives only
   * as long as this store. deny rules still override (checked first, absolute). */
  addSessionRule(rule: string, effect: RuleEffect = "allow"): void {
    this.sessionRules[effect].push(rule);
    this.bump();
    this.notify(rule, effect);
  }

  /** Record an "Always allow" decision from a sandbox-escalation prompt. Later
   * matching `escalate_sandbox` calls (same command-pattern rules as ordinary
   * bash Always) skip the hard ask floor for this session. Does not widen
   * ordinary (sandboxed) bash allows and is never persisted. */
  addSessionEscalationRule(rule: string): void {
    if (!rule.trim() || this.sessionEscalationAllows.includes(rule)) return;
    this.sessionEscalationAllows.push(rule);
    this.bump();
    this.notify(rule, "allow");
  }

  /** True when an escalated bash call matches a prior escalation Always grant. */
  escalationSessionAllowed(command: string, parsed: NonNullable<ReturnType<typeof parseCommand>>): boolean {
    return bashAllowRule(this.sessionEscalationAllows, command, parsed) !== null;
  }

  /** The session-scoped escalation grant list, read-only — exposed so the
   * rules-visibility surface can show exactly which unsandboxed commands the
   * user has approved for reuse this session. */
  sessionEscalationSnapshot(): string[] {
    return [...this.sessionEscalationAllows];
  }

  /** Add a config-scoped rule to the LIVE store (hot-apply a CRUD edit). Fires
   * the rule-added listener so pending prompts a new allow covers unlock. The
   * caller persists it to disk separately; this only updates the in-memory set. */
  addConfigRule(rule: string, effect: RuleEffect): void {
    if (!this.configRules[effect].includes(rule)) {
      this.configRules[effect].push(rule);
      this.bump();
    }
    this.notify(rule, effect);
  }

  /** Remove a config-scoped rule from the LIVE store (hot-apply a CRUD delete).
   * No-op when absent. */
  removeConfigRule(rule: string, effect: RuleEffect): void {
    const arr = this.configRules[effect];
    const i = arr.indexOf(rule);
    if (i >= 0) {
      arr.splice(i, 1);
      this.bump();
    }
  }

  /** Remove the last `count` session rules of `effect` (LIFO) — used by the
   * turn-scoped override cleanup (`allowed-tools` grants live one turn).
   * Removes all of that effect if `count` exceeds the count (no error). */
  removeLastSessionRules(effect: RuleEffect, count: number): void {
    if (count <= 0) return;
    const arr = this.sessionRules[effect];
    const toRemove = Math.min(count, arr.length);
    if (toRemove === 0) return;
    arr.splice(arr.length - toRemove, toRemove);
    this.bump();
  }
}

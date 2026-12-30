// User-authored deny / ask / allow rules and session grants.

import type { PermissionRuleScope, PolicyProvenance } from "@codepilot/contracts/permissions.js";
import { checkDangerousCommand } from "@codepilot/sandbox/sandbox.js";
import { bashAllowRule, firstMatch, firstSegmentMatch, firstUndecidableRule, isSandboxEscalation, literalRule, READ_ONLY_RULE } from "../bashRules.js";
import { normalizeBashPrimary } from "../bashView.js";
import { type ParsedCommand, isReadOnlyCommand, parseCommand } from "../commandSafety.js";
import { allHostsCoveredByDomainRules, domainRuleFor, firstDomainRuleMatchAnyHost } from "../networkDomains.js";
import { allow, ask, deny, type PolicyDecisionInput, type PolicyFacts, type StepVerdict } from "./request.js";

/** Which layer a matched rule lives in — first-listed scope wins, absent
 * when no attribution data covers it. String identity is the lookup key:
 * the same pattern in two layers attributes to the stronger one, which is
 * the layer a user inspecting the decision cares about. */
export function attributeRuleScope(req: PolicyDecisionInput, effect: "allow" | "ask" | "deny", rule: string): PermissionRuleScope | undefined {
  for (const layer of req.ruleScopes ?? []) {
    if ((layer.rules[effect] ?? []).includes(rule)) return layer.scope;
  }
  return undefined;
}

/** Provenance with rule-scope attribution folded in when available — the
 * one construction path for rule-caused provenance so no call site can
 * forget the scope half. */
export function ruleProvenance(
  req: PolicyDecisionInput,
  kind: "deny-rule" | "ask-rule" | "allow-rule" | "fallback-allow",
  effect: "allow" | "ask" | "deny",
  rule: string,
): PolicyProvenance {
  const scope = attributeRuleScope(req, effect, rule);
  return scope ? { kind, detail: rule, ruleScope: scope } : { kind, detail: rule };
}

/** First deny or ask rule the call falls under. A chained command or a search
 * with fallback hosts is caught when ANY part matches. */
export function restrictingRule(facts: PolicyFacts, effect: "deny" | "ask"): string | null {
  const { req, primary, view } = facts;
  const rules = req.rules?.[effect] ?? [];
  if (view) return firstSegmentMatch(rules, view.source, view.parsed);
  return firstMatch(rules, req.tool.name, primary, req.input) ?? firstDomainRuleMatchAnyHost(rules, req.tool.name, facts.network?.hosts ?? []);
}

/** A user rule the command might fall under once the shell expands it. */
export function undecidableRule(req: PolicyDecisionInput, parsed: ParsedCommand): string | null {
  return firstUndecidableRule([...(req.rules?.deny ?? []), ...(req.rules?.ask ?? [])], parsed);
}

/** Match `rules` against the call exactly the way explicit allow rules are
 * matched: bash chains need every segment covered, network calls need every
 * host covered, and a dangerous bash command counts as precisely covered only
 * by a single-command non-blanket rule. `precise` is true for everything that
 * is not a dangerous-bash precision failure. */
export function matchAllowRules(facts: PolicyFacts, rules: string[]): { rule: string; precise: boolean } | null {
  const { req, primary, view, network } = facts;
  const bash = view?.parsed;
  const hosts = network?.hosts ?? [];
  const allow = bash
    ? bashAllowRule(rules, primary!, bash, req.extraReadOnlyPrograms)
    : (firstMatch(rules, req.tool.name, primary, req.input) ??
      (hosts[0] && allHostsCoveredByDomainRules(rules, req.tool.name, hosts) ? domainRuleFor(req.tool.name, hosts[0]) : null));
  if (!allow) return null;
  let precise = true;
  if (bash && checkDangerousCommand(primary!).dangerous) {
    const spelledOut =
      [`bash(${primary!.trim()})`, literalRule("bash", primary!.trim())].includes(allow) && parseCommand(normalizeBashPrimary(primary!)).segments.length === 1;
    precise = allow !== "bash" && allow !== READ_ONLY_RULE && (bash.segments.length === 1 || spelledOut);
  }
  return { rule: allow, precise };
}

/** Which base-ask provenances a fallback (session always-allow) grant may
 * settle. Floor asks whose point is execution-time context — sensitive paths,
 * .git metadata, workspace boundary, sandbox expansion, escalation — stay
 * asks no matter what was granted before; a precisely matched dangerous
 * command is the one floor a scoped grant can answer. */
export function fallbackSettleable(p: PolicyProvenance): boolean {
  if (p.kind === "ask-rule" || p.kind === "tool-policy" || p.kind === "network" || p.kind === "default" || p.kind === "read-before-write") {
    return true;
  }
  return p.kind === "sensitive-floor" && p.detail === "dangerous-command";
}

export function denyRulesStep(facts: PolicyFacts): StepVerdict | undefined {
  const rule = restrictingRule(facts, "deny");
  return rule ? deny(`matched deny rule "${rule}"`, ruleProvenance(facts.req, "deny-rule", "deny", rule)) : undefined;
}

export function askRulesStep(facts: PolicyFacts): StepVerdict | undefined {
  const rule = restrictingRule(facts, "ask");
  if (rule) return ask(`matched ask rule "${rule}"`, ruleProvenance(facts.req, "ask-rule", "ask", rule));
  const undecided = facts.view ? undecidableRule(facts.req, facts.view.parsed) : null;
  if (!undecided) return undefined;
  return ask(`cannot tell whether rule "${undecided}" applies: part of the command is only known at runtime`, {
    kind: "sensitive-floor",
    detail: "unresolved-command",
    subject: undecided,
  });
}

/** A read-only command that the jail already runs safely needs no host jail
 * drop; a model-supplied `escalate_sandbox` flag must not turn a harmless
 * probe into an approval prompt. */
export function escalationRequestUnneeded(req: PolicyDecisionInput, view: PolicyFacts["view"]): boolean {
  if (!view || !isSandboxEscalation(req.input)) return false;
  if (req.sandboxOsEnforced !== true || req.sandboxStrictRead === true) return false;
  return isReadOnlyCommand(view.source, req.extraReadOnlyPrograms);
}

/** A session grant drops the jail for this command, so this runs only after
 * every step that could stop it. */
export function escalationStep(facts: PolicyFacts): StepVerdict | undefined {
  const { req, view } = facts;
  if (!view || !isSandboxEscalation(req.input)) return undefined;
  if (escalationRequestUnneeded(req, view)) return undefined;
  return req.escalationGranted
    ? allow("matched session escalation grant", {
        kind: "escalation",
        detail: "granted",
      })
    : ask("sandbox escalation needs approval", {
        kind: "escalation",
        detail: "ungranted",
      });
}

export function allowRulesStep(facts: PolicyFacts): StepVerdict | undefined {
  const hit = matchAllowRules(facts, facts.req.rules?.allow ?? []);
  if (!hit) return undefined;
  if (!hit.precise) {
    return ask("dangerous command requires a precise single-command allow rule", {
      kind: "sensitive-floor",
      detail: "dangerous-command",
    });
  }
  return allow(`matched allow rule "${hit.rule}"`, ruleProvenance(facts.req, "allow-rule", "allow", hit.rule));
}

// Permission-request construction: the approval-card payload assembly for a
// flagged tool call, independent of evaluation state.

import type { PermissionRequest, PolicyProvenance, SandboxEscalationScope } from "@codepilot/contracts/permissions.js";
import type { ToolPermissionDescriptor } from "@codepilot/contracts/toolDescriptor.js";
import type { ResolvedSandbox } from "@codepilot/sandbox/sandbox.js";
import { checkDangerousCommand, checkNetworkUpload, gitMetadataWriteHit, sensitivePathHit, writableRootForTarget } from "@codepilot/sandbox/sandbox.js";
import { describeReason, extractPrimaryArg, extractWritePaths, firstMatch, firstSegmentMatch, isSandboxEscalation, literalRule } from "./bashRules.js";
import { bashGrantText, bashViewOf, possibleBashWrites } from "./bashView.js";
import { analyzeCodeModeInput, codeModeCapabilityRule } from "./codeModeRisk.js";
import { gitConfigMutationHit } from "./commandSafety.js";
import { deriveBashAlwaysRules } from "./deriveAlways.js";
import { describeSandboxEscalationScope, escalationScopeFromInput } from "./escalationScope.js";
import type { NetworkTarget } from "./networkDomains.js";
import { domainRuleFor } from "./networkDomains.js";
import type { RuleBuckets } from "./permissionEngine.js";
import { suggestPermissionRule } from "./suggestRule.js";

/** Everything request construction needs from the live engine — evaluation
 * reads only, never mutation. */
interface PermissionRequestDeps {
  rules(): RuleBuckets;
  networkTargetFor(tool: ToolPermissionDescriptor, input: unknown): NetworkTarget | undefined;
  sandboxExpandFor(tool: ToolPermissionDescriptor, primary: string | undefined): { path: string } | undefined;
  sandbox?: { policy: ResolvedSandbox; cwd: string; osEnforced: boolean } | undefined;
  /** Config + session allow rules already in force — segments they cover do
   * not need a fresh grant, so the proposal names only what forced the ask. */
  coverageAllowRules?(): string[];
}

/** Whether an "always" grant can ever settle an ask with this provenance —
 * the server-side answer to "should the button exist" (available decisions
 * are server-provided; nothing client-side guesses). Mirrors
 * the fallback-settleable table with one tightening: user-authored `ask`
 * rules match again on the next invocation BEFORE any allow/fallback layer
 * is consulted, so a grant against them is structurally dead — and they are
 * deliberate user intent no amendment should undermine. */
export function alwaysSettleable(p: PolicyProvenance): boolean {
  if (p.kind === "ask-rule") return false;
  // Scheduled shell automations are approval-bound to the exact command and
  // working directory — the card promises future edits re-approve, so a
  // blanket `schedule` grant must never be offered.
  if (p.kind === "tool-policy" && p.detail === "scheduled-shell-command") return false;
  if (p.kind === "tool-policy" || p.kind === "network" || p.kind === "default" || p.kind === "read-before-write") {
    return true;
  }
  return p.kind === "sensitive-floor" && p.detail === "dangerous-command";
}

/** Build the synthetic bash input an escalation approval prompt carries, with
 * the concrete widening scope attached so the card renders the actual fence
 * instead of full host access. Exported for the escalation prompt wiring. */
export function sandboxEscalationPermissionInput(
  command: string,
  justification: string,
  scope?: SandboxEscalationScope,
): { command: string; escalate_sandbox: true; justification: string; escalation_scope?: SandboxEscalationScope } {
  return {
    command,
    escalate_sandbox: true,
    justification,
    ...(scope ? { escalation_scope: scope } : {}),
  };
}

/** Folder grant for a sandbox write denial. Sensitive and repository-metadata
 * targets keep their command-level floor instead of becoming a reusable root. */
export function writeDenialFolderGrant(target: string, cwd: string): { path: string } | undefined {
  if (!target) return undefined;
  if (sensitivePathHit(target, "write", cwd) || gitMetadataWriteHit(target, cwd)) return undefined;
  const path = writableRootForTarget(target, cwd);
  if (!path || sensitivePathHit(path, "write", cwd) || gitMetadataWriteHit(path, cwd)) return undefined;
  return { path };
}

function codeModeEffectsNote(profile: NonNullable<ReturnType<typeof analyzeCodeModeInput>>): string {
  return profile.opaque
    ? " Detected script effects: dynamic or obfuscated calls; always-allow is unavailable for this script."
    : ` Detected script effects: ${profile.summary}.`;
}

export function buildPermissionRequest(
  deps: PermissionRequestDeps,
  requestId: string,
  tool: ToolPermissionDescriptor,
  input: unknown,
  details?: { provenance: PolicyProvenance; reason?: string | undefined },
  overrides?: { sandboxExpand?: { path: string } },
): PermissionRequest {
  const primary = extractPrimaryArg(tool.name, input);
  const cwd = deps.sandbox?.cwd ?? process.cwd();
  const view = bashViewOf(tool.name, input, cwd);
  const writePaths = extractWritePaths(tool.name, input);
  const codeModeProfile = tool.name === "code_mode" ? analyzeCodeModeInput(input) : undefined;
  let reason = describeReason(tool.permission, tool.name, input);
  // Plugin origin attribution: plugin tool names are
  // arbitrary — not self-namespacing like MCP — so say who is asking.
  if (tool.pluginMeta?.pluginName) {
    reason = `[plugin "${tool.pluginMeta.pluginName}"] ${reason}`;
  }
  if (tool.name === "suggest_mode") {
    const mode = (input as { mode?: unknown | undefined } | null)?.mode;
    const why = (input as { reason?: unknown | undefined } | null)?.reason;
    const target = typeof mode === "string" ? mode : "?";
    const detail = typeof why === "string" && why.trim() ? why.trim() : "";
    reason =
      `Switch collaboration mode to ${target}. ` +
      `Allow once = this switch; Always allow = auto-accept future mode suggestions.` +
      (detail ? ` ${detail}` : "");
  } else if (tool.name === "plan" && (input as { action?: unknown | undefined } | null)?.action === "done") {
    const summary = (input as { summary?: unknown | undefined } | null)?.summary;
    reason = `Approve plan and switch to agent mode${typeof summary === "string" && summary.trim() ? `:\n${summary.trim()}` : "."}`;
  } else if (tool.name === "schedule" && (input as { shell_command?: unknown | undefined } | null)?.shell_command) {
    reason =
      "Create a scheduled shell automation. The exact command and working directory are approval-bound; " +
      "future edits must be approved again, and execution runs sandboxed without secret environment variables.";
  } else if (tool.name === "memory_write") {
    const scope = (input as { scope?: unknown | undefined } | null)?.scope === "user" ? "user" : "project";
    reason =
      scope === "user"
        ? "memory_write (scope=user, cross-repo): durable note will apply in other projects too."
        : "memory_write (scope=project): durable note for this project only.";
  }
  if (details?.provenance.kind === "tool-semantic" && details.reason) {
    reason = details.reason;
  }
  let sandboxEscalation: true | undefined;
  let sandboxEscalationScope: SandboxEscalationScope | undefined;
  const bash = view?.parsed;
  const matchedAsk = bash ? firstSegmentMatch(deps.rules().ask, primary!, bash) : firstMatch(deps.rules().ask, tool.name, primary, input);
  if (matchedAsk) {
    reason += ` Matched ask rule "${matchedAsk}".`;
  }
  if (tool.name === "bash" && primary) {
    const danger = checkDangerousCommand(primary);
    if (danger.dangerous) reason += ` DANGEROUS: ${danger.why}.`;
    const upload = checkNetworkUpload(primary);
    if (upload.upload) {
      reason += ` NETWORK UPLOAD: ${upload.why}; it may send local data off this machine.`;
    }
    if (isSandboxEscalation(input)) {
      sandboxEscalation = true;
      sandboxEscalationScope = escalationScopeFromInput(input);
      const why = (input as Record<string, unknown>).justification;
      const scopeText = describeSandboxEscalationScope(sandboxEscalationScope);
      const whyText = typeof why === "string" && why.trim() ? ` Reason: ${why.trim()}` : "";
      reason += ` ${scopeText}${whyText}`;
    }
  }
  // Network-tier call gated by domain: name the host(s) and carry the
  // session-accurate grant rule behind "this domain for the session" /
  // "save to project" / "save globally" (the decisions stay allow / always /
  // always-project / always-user).
  let networkDomain: PermissionRequest["networkDomain"];
  const netTarget = deps.networkTargetFor(tool, input);
  if (netTarget && netTarget.hosts.length > 0) {
    const host = netTarget.hosts[0]!;
    // A search is approved as a capability — the bare tool grant settles it —
    // so it never carries the domain-scoped payload; the reason still names
    // every provider lane the query may reach, for transparency. Only a fetch
    // keeps the per-domain approval flow.
    if (netTarget.kind === "search") {
      reason +=
        ` NETWORK: the search query goes to one of these providers — a fallback is ` +
        `contacted only when the earlier provider fails: ${netTarget.hosts.join(", ")}.`;
    } else {
      networkDomain = {
        host,
        hosts: [...netTarget.hosts],
        kind: netTarget.kind,
        rule: domainRuleFor(tool.name, host),
      };
      reason += ` NETWORK DOMAIN: ${host}.`;
    }
  }
  // Flag a sensitive system/credential target so the approval card states the
  // stakes — this is the ask forced by the sensitive-path floor in preflight.
  {
    const candidates = view
      ? possibleBashWrites(view)
      : (writePaths.length > 0 ? writePaths : tool.permission === "write" && primary ? [primary] : []).map((target) => ({ target, dir: cwd }));
    for (const { target, dir } of candidates) {
      const hit = sensitivePathHit(target, "write", dir);
      if (hit) {
        reason += ` SENSITIVE PATH: writing under ${hit} (system/credential location).`;
        break;
      }
      const gitHit = gitMetadataWriteHit(target, dir);
      if (gitHit) {
        reason += ` GIT METADATA: writing under ${gitHit} can corrupt history or plant a hook; use \`git\` subcommands instead.`;
        break;
      }
    }
    if (bash && gitConfigMutationHit(bash)) {
      reason += ` GIT CONFIG: this changes repository configuration that can select hooks or helper commands.`;
    }
  }
  if (tool.name === "apply_patch" && writePaths.length > 0) {
    reason = `Apply patch to ${writePaths.length} file(s):\n${writePaths.map((p) => `  ${p}`).join("\n")}`;
  }
  let sandboxExpand: { path: string } | undefined = overrides?.sandboxExpand;
  if (!sandboxExpand) {
    const expandCandidates = writePaths.length > 0 ? writePaths : tool.name === "bash" ? [] : primary ? [primary] : [];
    for (const p of expandCandidates) {
      sandboxExpand = deps.sandboxExpandFor(tool, p);
      if (sandboxExpand) break;
    }
  }
  if (sandboxExpand) {
    reason =
      `Write path is outside the sandbox writable roots. ` +
      `Allow once adds “${sandboxExpand.path}” for this session; ` +
      `Always allow (project) or (global) also saves it to sandbox.writablePaths. ` +
      reason;
  }
  // "Always" availability, decided here — never in the client. Network
  // domains carry one rule per listed host because policy requires EVERY
  // possible fallback host to be covered; other special flows (sandbox-expand
  // folders, unsandboxed escalation, mode switches) key off their flags as
  // before. For a plain ask the proposal carries exactly the rules the grant
  // will record, and its absence means no grant can work (hard floor,
  // invisible payload, user-authored ask rule).
  let alwaysProposal: PermissionRequest["alwaysProposal"];
  const modeSwitch = tool.name === "suggest_mode" || (tool.name === "plan" && (input as { action?: unknown | undefined } | null)?.action === "done");
  const specialFlow = Boolean(sandboxExpand) || sandboxEscalation === true || Boolean(networkDomain) || modeSwitch;
  if (networkDomain) {
    const rules = [...new Set(networkDomain.hosts.map((host) => domainRuleFor(tool.name, host)))];
    alwaysProposal = {
      rules,
      ...(rules.length > 1
        ? {
            why: "covers every listed host; a future unlisted fallback host still asks",
          }
        : {}),
    };
  } else if (!specialFlow && details && alwaysSettleable(details.provenance)) {
    if (tool.name === "bash" && primary) {
      const coverage = deps.coverageAllowRules?.() ?? [];
      const grant = bashGrantText(primary);
      const d = deriveBashAlwaysRules(grant, coverage);
      // Always allow records this command line for the session. Prefix
      // widening is not part of the grant; a later different line asks again.
      // Derivation still decides when no text rule can vouch for the payload.
      if (d.kind !== "none") {
        alwaysProposal = {
          rules: [literalRule("bash", grant)],
          exact: true,
          ...(d.triggers.length > 0 ? { triggers: d.triggers } : {}),
          ...(d.reason ? { why: d.reason } : {}),
        };
      }
    } else if (tool.name === "code_mode" && codeModeProfile) {
      const rule = codeModeCapabilityRule(codeModeProfile);
      if (rule) {
        alwaysProposal = {
          rules: [rule],
          why: "matches scripts with the same detected effects",
        };
      }
    } else {
      alwaysProposal = { rules: [suggestPermissionRule(tool, input)] };
    }
  }
  if (codeModeProfile) reason += codeModeEffectsNote(codeModeProfile);
  return {
    requestId,
    toolName: tool.name,
    input,
    reason,
    ...(sandboxExpand ? { sandboxExpand } : {}),
    ...(sandboxEscalation ? { sandboxEscalation } : {}),
    ...(sandboxEscalationScope ? { sandboxEscalationScope } : {}),
    ...(networkDomain ? { networkDomain } : {}),
    ...(tool.pluginMeta?.pluginName ? { pluginName: tool.pluginMeta.pluginName } : {}),
    ...(alwaysProposal ? { alwaysProposal } : {}),
    // The deciding cause rides the wire: the card answers "why am I being
    // asked" from data, not from parsing the English reason. undefined when
    // the construction path predates provenance threading (defensive —
    // engines always pass it).
    ...(details?.provenance ? { provenance: details.provenance } : {}),
  };
}

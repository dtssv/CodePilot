// Permission-request construction: the approval-card payload assembly for a
// flagged tool call. Extracted from the engine so request shaping stays
// independent of evaluation state.

import {
  checkDangerousCommand,
  checkNetworkUpload,
  gitMetadataWriteHit,
  sensitivePathHit,
} from "../sandbox/sandbox.js";
import type { ToolDef } from "../tools/types.js";
import type { PermissionRequest } from "../types.js";
import {
  describeReason,
  extractPrimaryArg,
  extractWritePaths,
  firstMatch,
  firstSegmentMatch,
  isSandboxEscalation,
} from "./bashRules.js";
import {
  extractBashWriteTargets,
  gitConfigMutationHit,
  parseCommand,
} from "./commandSafety.js";
import { domainRuleFor } from "./networkDomains.js";
import type { RuleBuckets } from "./permissionEngine.js";
import type { NetworkTarget } from "./networkDomains.js";
import type { ResolvedSandbox } from "../sandbox/sandbox.js";

/** Everything request construction needs from the live engine — evaluation
 * reads only, never mutation. */
export interface PermissionRequestDeps {
  rules(): RuleBuckets;
  networkTargetFor(tool: ToolDef, input: unknown): NetworkTarget | undefined;
  sandboxExpandFor(tool: ToolDef, primary: string | undefined): { path: string } | undefined;
  sandbox?: { policy: ResolvedSandbox; cwd: string; osEnforced: boolean };
}

export function buildPermissionRequest(
  deps: PermissionRequestDeps,
  requestId: string,
  tool: ToolDef,
  input: unknown,
): PermissionRequest {
  const primary = extractPrimaryArg(tool.name, input);
  const writePaths = extractWritePaths(tool.name, input);
  let reason = describeReason(tool.permission, tool.name, input);
  // Plugin origin attribution: plugin tool names are
  // arbitrary — not self-namespacing like MCP — so say who is asking.
  if (tool.pluginMeta?.pluginName) {
    reason = `[plugin "${tool.pluginMeta.pluginName}"] ${reason}`;
  }
  if (tool.name === "suggest_mode") {
    const mode = (input as { mode?: unknown } | null)?.mode;
    const why = (input as { reason?: unknown } | null)?.reason;
    const target = typeof mode === "string" ? mode : "?";
    const detail = typeof why === "string" && why.trim() ? why.trim() : "";
    reason =
      `Switch collaboration mode to ${target}. ` +
      `Allow once = this switch; Always allow = auto-accept future mode suggestions.` +
      (detail ? ` ${detail}` : "");
  } else if (tool.name === "plan" && (input as { action?: unknown } | null)?.action === "done") {
    const summary = (input as { summary?: unknown } | null)?.summary;
    reason =
      `Approve plan and switch to agent mode` +
      (typeof summary === "string" && summary.trim()
        ? `:\n${summary.trim()}`
        : ".");
  } else if (tool.name === "schedule" && (input as { shell_command?: unknown } | null)?.shell_command) {
    reason =
      "Create a scheduled shell automation. The exact command and working directory are approval-bound; " +
      "future edits must be approved again, and execution runs sandboxed without secret environment variables.";
  } else if (tool.name === "memory_write") {
    const scope = (input as { scope?: unknown } | null)?.scope === "user" ? "user" : "project";
    reason =
      scope === "user"
        ? "memory_write (scope=user, cross-repo): durable note will apply in other projects too."
        : "memory_write (scope=project): durable note for this project only.";
  }
  let sandboxEscalation: true | undefined;
  const bash = tool.name === "bash" && primary !== undefined ? parseCommand(primary) : undefined;
  const matchedAsk = bash
    ? firstSegmentMatch(deps.rules().ask, primary!, bash)
    : firstMatch(deps.rules().ask, tool.name, primary, input);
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
      const why = (input as Record<string, unknown>).justification;
      reason +=
        ` SANDBOX ESCALATION: this command will run WITHOUT the OS sandbox` +
        ` (full host access for this one command).` +
        (typeof why === "string" && why.trim() ? ` Reason: ${why.trim()}` : "");
    }
  }
  // Network-tier call gated by domain: name the host(s) and carry the
  // session-accurate grant rule behind "this domain for the session" /
  // "save to project" (the decisions stay allow / always / always-project).
  let networkDomain: PermissionRequest["networkDomain"];
  const netTarget = deps.networkTargetFor(tool, input);
  if (netTarget && netTarget.hosts.length > 0) {
    const host = netTarget.hosts[0]!;
    networkDomain = {
      host,
      hosts: [...netTarget.hosts],
      kind: netTarget.kind,
      rule: domainRuleFor(tool.name, host),
    };
    reason +=
      netTarget.kind === "search"
        ? ` NETWORK DOMAIN: the search query is sent to ${netTarget.hosts.join(", ")}.`
        : ` NETWORK DOMAIN: ${host}.`;
  }
  // Flag a sensitive system/credential target so the approval card states the
  // stakes — this is the ask forced by the sensitive-path floor in preflight.
  {
    const cwd = deps.sandbox?.cwd ?? process.cwd();
    const candidates =
      bash && primary
        ? extractBashWriteTargets(primary, bash)
        : writePaths.length > 0
          ? writePaths
          : primary
            ? [primary]
            : [];
    for (const p of candidates) {
      const hit = sensitivePathHit(p, "write", cwd);
      if (hit) {
        reason += ` SENSITIVE PATH: writing under ${hit} (system/credential location).`;
        break;
      }
      const gitHit = gitMetadataWriteHit(p, cwd);
      if (gitHit) {
        reason +=
          ` GIT METADATA: writing under ${gitHit} can corrupt history or plant a hook; ` +
          `use \`git\` subcommands instead.`;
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
  let sandboxExpand: { path: string } | undefined;
  const expandCandidates = writePaths.length > 0 ? writePaths : primary ? [primary] : [];
  for (const p of expandCandidates) {
    sandboxExpand = deps.sandboxExpandFor(tool, p);
    if (sandboxExpand) break;
  }
  if (sandboxExpand) {
    reason =
      `Write path is outside the sandbox writable roots. ` +
      `Allow once adds “${sandboxExpand.path}” for this session; ` +
      `Always allow also saves it to sandbox.writablePaths. ` +
      reason;
  }
  return {
    requestId,
    toolName: tool.name,
    input,
    reason,
    ...(sandboxExpand ? { sandboxExpand } : {}),
    ...(sandboxEscalation ? { sandboxEscalation } : {}),
    ...(networkDomain ? { networkDomain } : {}),
    ...(tool.pluginMeta?.pluginName ? { pluginName: tool.pluginMeta.pluginName } : {}),
  };

}

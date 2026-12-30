// Derivation of the "always allow" grant rule, narrowed to the invocation:
// bash → exact command-line rule; network → contacted host; file tools →
// the exact path; else → bare tool name. Session-scoped; deny overrides.

import type { ToolPermissionDescriptor } from "@codepilot/contracts/toolDescriptor.js";
import { extractPrimaryArg, extractWritePaths, literalRule, normalizeFileRulePath } from "./bashRules.js";
import { bashGrantText } from "./bashView.js";
import { domainRuleFor } from "./networkDomains.js";
import { analyzeCodeModeInput, codeModeCapabilityRule } from "./codeModeRisk.js";

export function suggestPermissionRule(tool: ToolPermissionDescriptor, input?: unknown): string {
  if (tool.name === "bash") {
    const primary = extractPrimaryArg("bash", input);
    if (!primary) return "bash";
    return literalRule("bash", bashGrantText(primary));
  }
  if (tool.name === "code_mode") {
    const primary = extractPrimaryArg("code_mode", input);
    if (!primary) return "code_mode";
    const profile = analyzeCodeModeInput(input);
    return codeModeCapabilityRule(profile) ?? literalRule("code_mode", primary);
  }
  // Network tools scope to the contacted host: `web_fetch(domain:docs.x.dev)`.
  // A search is approved as a capability instead — the bare tool rule covers
  // every provider lane, so a fallback or endpoint change never re-asks.
  if (tool.permission === "network" && !tool.mcpMeta && tool.networkTarget) {
    try {
      const target = tool.networkTarget(input as never);
      if (target?.kind === "search") return tool.name;
      const host = target?.hosts[0];
      if (host) return domainRuleFor(tool.name, host);
    } catch {
      /* unparseable input: fall back to the bare tool name */
    }
  }
  // File tools scope to the exact path of this call.
  if (tool.permission === "write" || tool.permission === "read") {
    const paths = extractWritePaths(tool.name, input);
    const target = paths[0] ?? extractPrimaryArg(tool.name, input);
    if (target) return literalRule(tool.name, normalizeFileRulePath(target));
  }
  return tool.name;
}

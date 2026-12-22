// Derivation of the "always allow" grant rule, narrowed to the invocation:
// bash → exact command-line rule; network → contacted host; file tools →
// containing directory; else → bare tool name. Session-scoped; deny overrides.

import type { ToolPermissionDescriptor } from "@codepilot/contracts/toolDescriptor.js";
import { extractPrimaryArg, extractWritePaths, suggestBashRule } from "./bashRules.js";
import { domainRuleFor } from "./networkDomains.js";

export function suggestPermissionRule(tool: ToolPermissionDescriptor, input?: unknown): string {
  if (tool.name === "bash") {
    const primary = extractPrimaryArg("bash", input);
    if (!primary) return "bash";
    return suggestBashRule(primary);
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
  // File tools scope to the target's directory.
  if (tool.permission === "write" || tool.permission === "read") {
    const paths = extractWritePaths(tool.name, input);
    const target = paths[0] ?? extractPrimaryArg(tool.name, input);
    if (target && (target.includes("/") || target.includes("\\"))) {
      const dir = target.replace(/[\\/][^\\/]*$/, "");
      if (dir) return `${tool.name}(${dir}/*)`;
    }
  }
  return tool.name;
}

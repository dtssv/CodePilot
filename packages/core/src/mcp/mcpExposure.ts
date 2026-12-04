// Per-server and per-tool exposure resolution. A server's `exposure` sets the
// default reachability of its tools; `toolExposure` overrides individual
// tools, with exact names winning over `*` patterns and the first matching
// pattern winning. `deferred` and `codemode` resolve to the same effective
// behavior — both keep the tool off the wire and reachable through indirect
// discovery — so the resolver collapses them to one reachability class.

export type McpExposure = "direct" | "codemode" | "deferred" | "hidden";

/** Effective reachability after resolution. `indirect` covers both codemode
 * and deferred: off the wire, reachable through code_mode / meta discovery. */
export type McpReachability = "direct" | "indirect" | "hidden";

function matchesPattern(pattern: string, toolName: string): boolean {
  if (!pattern.includes("*")) return false;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${escaped.replace(/\*/g, ".*")}$`);
  return re.test(toolName);
}

/** Resolve one tool's effective exposure for a server. Exact keys in
 * `toolExposure` win over patterns; among patterns the first match in object
 * insertion order wins; otherwise the server-level default applies. */
export function resolveMcpToolExposure(
  serverExposure: McpExposure | undefined,
  toolExposure: Record<string, McpExposure> | undefined,
  toolName: string,
): McpExposure {
  if (toolExposure) {
    const exact = toolExposure[toolName];
    if (exact !== undefined) return exact;
    for (const key of Object.keys(toolExposure)) {
      if (matchesPattern(key, toolName)) return toolExposure[key]!;
    }
  }
  return serverExposure ?? "codemode";
}

/** Collapse the exposure level to its reachability class. */
export function mcpReachability(exposure: McpExposure): McpReachability {
  if (exposure === "direct") return "direct";
  if (exposure === "hidden") return "hidden";
  return "indirect";
}

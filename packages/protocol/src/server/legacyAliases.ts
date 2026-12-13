/** Legacy flat RPC names accepted as aliases for their namespaced successors,
 * so pre-namespace clients keep working against a newer daemon. Parameter and
 * result shapes are unchanged — the rename was purely organizational — so an
 * alias is a pure name rewrite with no payload adaptation. New clients must
 * use the canonical names; aliases exist only for cross-version tolerance and
 * are not part of the documented surface. */
export const LEGACY_METHOD_ALIASES: Record<string, string> = {
  "session/branch": "session/history/branch",
  "session/branchTree": "session/history/branchTree",
  "session/clear-context": "session/compaction/clear",
  "session/compact": "session/compaction/compact",
  "session/contextCountPrecise": "session/compaction/countPrecise",
  "session/contextReport": "session/compaction/report",
  "session/describeAgents": "session/introspection/describeAgents",
  "session/describeHooks": "session/introspection/describeHooks",
  "session/editContext": "session/history/editContext",
  "session/fork": "session/history/fork",
  "session/fork-points": "session/history/forkPoints",
  "session/getBudgetReport": "session/introspection/budgetReport",
  "session/getCacheWaste": "session/introspection/cacheWaste",
  "session/getEndpoint": "session/models/getEndpoint",
  "session/getSandboxStatus": "session/sandbox/status",
  "session/invocationLedger": "session/introspection/invocationLedger",
  "session/pinMessage": "session/compaction/pinMessage",
  "session/redo": "session/history/redo",
  "session/reload": "session/lifecycle/reload",
  "session/rewind": "session/history/rewind",
  "session/rewindTargets": "session/history/rewindTargets",
  "session/setMode": "session/modes/set",
  "session/setModel": "session/models/set",
  "session/setPermissionMode": "session/permissions/setMode",
  "session/setPreset": "session/permissions/setPreset",
  "session/setReasoningEffort": "session/models/setReasoningEffort",
  "session/undo": "session/history/undo",
};

/** Resolve a wire-visible method name to its canonical form — identity for
 * anything that is not a legacy alias. */
export function canonicalMethod(method: string): string {
  return LEGACY_METHOD_ALIASES[method] ?? method;
}

/** Legacy names that alias the given canonical method, for dual registration. */
export function legacyNamesFor(canonical: string): string[] {
  const out: string[] = [];
  for (const [legacy, target] of Object.entries(LEGACY_METHOD_ALIASES)) {
    if (target === canonical) out.push(legacy);
  }
  return out;
}

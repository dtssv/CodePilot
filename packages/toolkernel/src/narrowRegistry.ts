// Registry narrowing algebra: restrict a tool registry to an explicit name
// list, never widening back on typos. Leaf module — pure ToolRegistry operations.

import { ToolRegistry } from "./types.js";

/**
 * Narrow a sub-agent registry to `tools`. Names not in the pool are dropped
 * (never granted). If every name is out-of-pool, returns an empty registry
 * rather than widening back to the full pool.
 */
export function narrowSubagentTools(
  pool: ToolRegistry,
  tools: string[] | undefined,
): { registry: ToolRegistry; dropped: string[] } {
  if (!tools || tools.length === 0) {
    return { registry: pool, dropped: [] };
  }
  const registry = new ToolRegistry();
  const dropped: string[] = [];
  for (const n of tools) {
    const t = pool.get(n);
    if (t) registry.register(t);
    else dropped.push(n);
  }
  // Never widen back to the full pool when every requested tool was out-of-pool:
  // a typo in a narrowing list must not silently grant broader capabilities.
  return { registry, dropped };
}

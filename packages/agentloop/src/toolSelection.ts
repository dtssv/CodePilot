// Tool-table construction for a turn: lazy-MCP deferral, cache-stable
// ordering, per-turn filtering, and the session-monotonic advertised-name set
// that keeps tool ordering stable for prompt-cache prefix reuse.

import { type ToolDef, type ToolRegistry } from "@codepilot/kernel/types.js";
import type { ProviderToolDef } from "@codepilot/contracts/chatProvider.js";
import { toProviderToolDef } from "@codepilot/kernel/schemaCache.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import { applyModelToolPolicy, filterToolsByMode, filterToolsByModel, type ToolExposureRule, type EditToolPreference } from "@codepilot/kernel/modes.js";
import { isDirectWireTool, isSearchActivatableTool } from "@codepilot/kernel/wirePolicy.js";

// Tool-table construction
// ---------------------------------------------------------------------------

/** Decide whether a turn lazily surfaces MCP tools (hide individual schemas,
 * expose only the `mcp` meta-tool). "lazy" always defers, "eager" never,
 * "auto" (default) defers once MCP tool count exceeds the threshold (default 2). */
export function decideLazyMcp(mcpToolCount: number, discovery: "auto" | "lazy" | "eager" | undefined, lazyThreshold: number | undefined): boolean {
  if (mcpToolCount <= 0) return false;
  const mode = discovery ?? "auto";
  if (mode === "lazy") return true;
  if (mode === "eager") return false;
  // Default threshold 2 — align with progressive MCP disclosure: defer schemas
  // early so the tools block stays small (override via mcpLazyThreshold).
  return mcpToolCount > (lazyThreshold ?? 2);
}

/** Provider-facing tool definitions for a turn (mode + exposure filtered).
 * With `previouslyAdvertised` the wire set is session-monotonic: names already
 * sent stay even if mode/lazy would drop them (execute-time deny still
 * enforces mode). Stable order: builtin → plugin → mcp, then name. */
export function buildProviderToolDefs(tools: ToolRegistry, mode: AgentMode, opts: TurnToolFilterOptions = {}): ProviderToolDef[] {
  return selectToolsForTurn(tools, mode, opts).map(toProviderToolDef);
}

/** Options for the per-turn tool filter chain. `lazyMcp` / `lazyPlugin` hide
 * the individual schemas of that source (reached on demand through the `mcp` /
 * `tool_catalog` meta-tool, which are themselves built-ins and stay visible). */
interface TurnToolFilterOptions {
  lazyMcp?: boolean | undefined;
  lazyPlugin?: boolean | undefined;
  model?: string | undefined;
  toolExposure?: ToolExposureRule[] | undefined;
  /** Edit-primitive policy (`CodepilotConfig.editTool`); default `auto` =
   * one of `edit_file` / `apply_patch` by model family. Needs `model`. */
  editTool?: EditToolPreference | undefined;
  /** Names already advertised this session; re-included so mode/lazy flips
   * never shrink the tools prefix. Under `deferredWire` only direct-allowlist
   * names may sticky. */
  previouslyAdvertised?: ReadonlySet<string> | undefined;
  /** Deferred tools activated by discovery. Activation is an overlay on top
   * of the static declaration: the ToolDef keeps its original exposure, while
   * this session admits the activated subset to the direct wire. */
  activatedToolNames?: ReadonlySet<string> | undefined;
  /** Keep only the direct-wire allowlist on `tools[]`; deferred tools are
   * reached via `code_mode.tools.*` until discovery activates them. */
  deferredWire?: boolean | undefined;
}

/** Source rank for contiguous cache prefix: builtins first. */
function sourceRank(source: ToolDef["source"]): number {
  if (source === "plugin") return 1;
  if (source === "mcp") return 2;
  return 0; // builtin / undefined
}

/** Stable sort: builtin → plugin → mcp, then name. */
export function sortToolsForCache(tools: readonly ToolDef[], advertisedOrder?: ReadonlySet<string>): ToolDef[] {
  const base = tools.slice().sort((a, b) => {
    const d = sourceRank(a.source) - sourceRank(b.source);
    if (d !== 0) return d;
    return a.name.localeCompare(b.name);
  });
  if (!advertisedOrder || advertisedOrder.size === 0) return base;
  const byName = new Map(base.map((t) => [t.name, t]));
  const ordered: ToolDef[] = [];
  const placed = new Set<string>();
  for (const name of advertisedOrder) {
    const tool = byName.get(name);
    if (!tool || placed.has(name)) continue;
    ordered.push(tool);
    placed.add(name);
  }
  for (const tool of base) {
    if (!placed.has(tool.name)) ordered.push(tool);
  }
  return ordered;
}

/** Mode → lazy → exposure + edit primitive → deferred-wire direct/activated
 * set → session-monotonic union → stable sort. */
export function selectToolsForTurn(tools: ToolRegistry, mode: AgentMode, opts: TurnToolFilterOptions = {}): ToolDef[] {
  let visible = filterToolsByMode(tools.all(), mode);
  // Deferred discovery depends on code_mode being callable. Restricted modes
  // deny that meta-tool, curated registries such as sub-agents may omit it,
  // and a per-model exposure rule may drop it. Shrinking the wire in any of
  // those cases would remove tools with no replacement discovery path.
  const codeMode = visible.find((t) => t.name === "code_mode");
  const codeModeReachable = codeMode !== undefined && (!opts.model || filterToolsByModel([codeMode], opts.model, opts.toolExposure).length > 0);
  const deferredWire = opts.deferredWire === true && mode === "agent" && codeModeReachable;
  const activated = (tool: ToolDef): boolean => opts.activatedToolNames?.has(tool.name) === true && isSearchActivatableTool(tool);
  // deferredWire implies MCP/plugin schemas never ride the wire (even if
  // discovery is "eager"); otherwise honour explicit lazy flags. Discovery
  // activation is the one MCP exception: it is a session decision made after
  // registration, not the server's static exposure declaration.
  if (deferredWire || opts.lazyMcp) {
    // Direct-exposure MCP tools ride the wire like builtins — the source
    // filter must not swallow them before the evaluator is consulted below.
    visible = visible.filter((t) => t.source !== "mcp" || isDirectWireTool(t) || activated(t));
  }
  if (deferredWire || opts.lazyPlugin) {
    visible = visible.filter((t) => t.source !== "plugin");
  }
  // Per-model downgrade + single edit primitive (see tools/modes).
  visible = applyModelToolPolicy(visible, opts.model, {
    toolExposure: opts.toolExposure,
    editTool: opts.editTool,
  });
  if (deferredWire) {
    visible = visible.filter((t) => isDirectWireTool(t) || activated(t));
  }

  const prev = opts.previouslyAdvertised;
  if (prev && prev.size > 0) {
    const byName = new Map(visible.map((t) => [t.name, t]));
    for (const name of prev) {
      if (byName.has(name)) continue;
      const kept = tools.get(name);
      if (!kept) continue;
      // Never sticky-advertise deferred tools under deferredWire unless this
      // session activated them through discovery.
      if (deferredWire && !isDirectWireTool(kept) && !activated(kept)) continue;
      byName.set(name, kept);
    }
    visible = [...byName.values()];
  }

  return sortToolsForCache(visible, prev);
}

/** Names the model is told it can call this turn — the same filter chain as
 * `buildProviderToolDefs`, so the system-prompt ad never lists an omitted tool. */
export function listAdvertisedToolNames(tools: ToolRegistry, mode: AgentMode, opts: TurnToolFilterOptions = {}): string[] {
  return selectToolsForTurn(tools, mode, opts).map((t) => t.name);
}

/** Record the final wire names into a session set (monotonic growth). */
export function rememberAdvertisedToolNames(advertised: Set<string>, names: readonly string[]): void {
  for (const n of names) advertised.add(n);
}

/** Reseed the monotonic union from persisted `tool_surface` control events so a
 * reload continues the same wire surface the pre-restart session advertised. */
export function seedAdvertisedToolNames(advertised: Set<string>, events: readonly { type: string; names?: string[] | undefined }[]): void {
  for (const e of events) {
    if (e.type !== "tool_surface" || !Array.isArray(e.names)) continue;
    for (const n of e.names) advertised.add(n);
  }
}

/** Reseed discovery activations from their durable control events. Unlike the
 * advertised-name union these events are additive facts, so every occurrence
 * contributes rather than only the latest snapshot. */
export function seedActivatedToolNames(activated: Set<string>, events: readonly { type: string; names?: string[] | undefined }[]): void {
  for (const e of events) {
    if (e.type !== "tool_activation" || !Array.isArray(e.names)) continue;
    for (const n of e.names) activated.add(n);
  }
}

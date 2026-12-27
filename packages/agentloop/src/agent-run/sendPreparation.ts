// Per-turn wire preparation: which tool schemas the provider sees, which are
// callable in the current mode, and the volatile notices telling the model
// about the gap. The wire set is session-monotonic for prompt-cache
// continuity, so a schema can stay visible after a mode switch made it
// uncallable; the notices (never the persisted transcript) explain it.

import { buildProviderToolDefs, decideLazyMcp, rememberAdvertisedToolNames, selectToolsForTurn } from "../toolSelection.js";
import { resolveDeferredWire } from "@codepilot/kernel/wirePolicy.js";
import type { ProviderToolDef } from "@codepilot/contracts/chatProvider.js";
import { boundWireModel } from "../providerCall.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";

interface TurnWire {
  providerTools: ProviderToolDef[];
  /** Notices for the volatile live context, newest-set notice first. */
  notices: string[];
  /** Fingerprint of the "newly available" notice just emitted (or carried). */
  noticeSig: string;
}

/** Build the per-turn wire view. `priorNoticeSig` is the caller-held fingerprint
 * from the previous turn; the returned `noticeSig` replaces it. */
export function prepareTurnWire(deps: AgentDeps, agentMode: AgentMode, priorNoticeSig: string): TurnWire {
  // Decide whether to lazily surface MCP / plugin tools (hide their schemas,
  // expose the `mcp` / `tool_catalog` meta-tool) based on config + how many
  // tools of that source exist this turn.
  const mcpToolCount = deps.tools.all().filter((t) => t.source === "mcp").length;
  const lazyMcp = decideLazyMcp(mcpToolCount, deps.config.mcpToolDiscovery, deps.config.mcpLazyThreshold);
  const pluginToolCount = deps.tools.all().filter((t) => t.source === "plugin").length;
  const lazyPlugin = decideLazyMcp(pluginToolCount, deps.config.pluginToolDiscovery ?? "eager", deps.config.pluginLazyThreshold);
  const wireModel = boundWireModel(deps, deps.provider);
  const providerTools = buildProviderToolDefs(deps.tools, agentMode, {
    lazyMcp,
    lazyPlugin,
    model: wireModel,
    toolExposure: deps.config.toolExposure,
    editTool: deps.config.editTool,
    previouslyAdvertised: deps.advertisedToolNames,
    activatedToolNames: deps.activatedToolNames,
    deferredWire: resolveDeferredWire(deps.config),
  });
  const callableNow = new Set(
    selectToolsForTurn(deps.tools, agentMode, {
      lazyMcp,
      lazyPlugin,
      model: wireModel,
      toolExposure: deps.config.toolExposure,
      editTool: deps.config.editTool,
      activatedToolNames: deps.activatedToolNames,
      deferredWire: resolveDeferredWire(deps.config),
    }).map((t) => t.name),
  );
  const wireNames = providerTools.map((t) => t.name);
  const visibleButUncallable = wireNames.filter((n) => !callableNow.has(n)).sort();
  const newlyCallable = [...callableNow].filter((n) => !deps.advertisedToolNames?.has(n)).sort();
  const notices: string[] = [];
  if (visibleButUncallable.length > 0) {
    notices.push(
      `These tools have a visible schema but are NOT callable in the current ` +
        `${agentMode} mode — a call is refused without effect: ${visibleButUncallable.join(", ")}.`,
    );
  }
  // "Newly available" is event-like: show it once, on the turn the set grew.
  // The uncallable list above is state-like and rides every turn it holds.
  const newlySig = newlyCallable.join(",");
  if (newlyCallable.length > 0 && deps.advertisedToolNames && deps.advertisedToolNames.size > 0 && newlySig !== priorNoticeSig) {
    notices.push(`Newly available since the previous turn: ${newlyCallable.join(", ")}.`);
  }
  if (deps.advertisedToolNames) {
    if (deps.rememberAdvertisedToolNames) deps.rememberAdvertisedToolNames(wireNames);
    if (deps.advertisedToolNames instanceof Set) rememberAdvertisedToolNames(deps.advertisedToolNames, wireNames);
  }
  return { providerTools, notices, noticeSig: newlySig };
}

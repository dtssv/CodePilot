// Memory recall before compaction and the background memory extraction pipeline.

import { extractSessionMemory, type MemoryConsolidationConfig, maybeConsolidateMemory } from "@codepilot/memory/memoryConsolidation.js";
import { recallRelevantMemoriesDetailed } from "@codepilot/memory/memoryRecall.js";
import { prepareCall } from "../sessionUtils.js";
import type { CompactionEconomyHost } from "./types.js";

export async function recallRelevantMemories(host: CompactionEconomyHost, query: string): Promise<string | null> {
  if (host.config.autoMemoryEnabled === false) return null;
  if (host.config.memory?.autoRecall === false) return null;
  if (!query || query.trim().length === 0) return null;
  try {
    const alreadyRead = new Set<string>();
    for (const e of host.events) {
      if (e.type === "tool_call" && (e as { name?: string | undefined }).name === "read_file") {
        const p = (e as { input?: { path?: string | undefined } | undefined }).input?.path;
        if (typeof p === "string") alreadyRead.add(p);
      }
    }
    const result = await recallRelevantMemoriesDetailed({
      provider: host.providerOverride ?? prepareCall(host.config, "small").adapter,
      smallModel: host.config.smallModel,
      cwd: host.cwd,
      query,
      recallMax: host.config.memory?.recallMax,
      alreadyRead,
      sessionBytesUsed: host.recallSessionChars,
      maxUnusedDays: host.config.memory?.maxUnusedDays,
      signal: host.cancelController?.signal,
    });
    if (!result) return null;
    host.setRecallSessionChars(host.recallSessionChars + result.attachedChars);
    return result.block;
  } catch {
    return null;
  }
}

/**
 * If the last provider input (or a usage event on a resumed transcript)
 * already nears the configured window, force compaction before sending.
 */

export async function runMemoryPipeline(host: CompactionEconomyHost): Promise<void> {
  if (host.config.autoMemoryEnabled === false) return;
  if (host.memoryPipelineInFlight) return;
  host.setMemoryPipelineInFlight(true);
  try {
    const cfg: MemoryConsolidationConfig = {
      enabled: true,
      minHoursBetweenConsolidation: host.config.memoryConsolidationMinHours,
      minDraftsForConsolidation: host.config.memoryConsolidationMinDrafts,
    };
    const deps = {
      cwd: host.cwd,
      provider: host.providerOverride ?? prepareCall(host.config, "small").adapter,
      model: host.config.smallModel,
      config: cfg,
      redactPatterns: host.redactPatterns,
    };
    // Do not auto-extract every turn (default off). Existing drafts can
    // still consolidate when the dual gate fires.
    if (host.config.memory?.autoExtract === true) {
      await extractSessionMemory(host.events, deps).catch(() => 0);
    }
    const consolidated = await maybeConsolidateMemory(deps).catch(() => false);
    // A consolidation rewrote MEMORY.md; mark the index stale so the next
    // turn rebuilds the system prompt with the updated memory.
    if (consolidated) {
      host.setMemoryIndexDirty(true);
      // A memory rewrite may add/change a `## Compact Instructions` section.
      host.compactionState.setInstructions(undefined);
    }
  } catch {
    /* fail-soft: memory consolidation never blocks the session */
  } finally {
    host.setMemoryPipelineInFlight(false);
  }
}

/** Cancel any pending prompt-cache warm (next real turn supersedes it, or
 * the session is disposed). */

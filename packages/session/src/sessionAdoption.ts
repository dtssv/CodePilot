// Init-time adoption wiring: bridges the session into the detached-subagent
// adoption machinery. The heavy scanner stays behind a dynamic import so the
// session folder carries no static edge into subagent orchestration.

import { recordAdoptedUsage, type AdoptedUsageHost } from "@codepilot/context/usageAccounting.js";
import type { BackgroundSubagentMeta, BackgroundSubagentRegistry } from "./tools/index.js";

interface AdoptionHost extends AdoptedUsageHost {
  cwd: string;
  id: string;
  backgroundSubagents: BackgroundSubagentRegistry;
  deliverBackgroundCompletion(meta: BackgroundSubagentMeta): void;
}

/** Reconcile children this session parented before a daemon restart — reattach
 * the live, deliver the finished, record the crashed. Fire-and-forget:
 * construction must not block on process probing. */
export async function adoptDetachedOnInit(host: AdoptionHost): Promise<void> {
  const { adoptDetachedSubagents } = await import("@codepilot/subagent/detachedAdopt.js");
  const { projectStatePath } = await import("@codepilot/platform/projectState.js");
  void adoptDetachedSubagents({
    stateDir: projectStatePath(host.cwd),
    parentSessionId: host.id,
    registry: host.backgroundSubagents,
    deliver: ({ sessionId, summary, ok, runSeq }) => {
      host.deliverBackgroundCompletion({
        sessionId,
        summary,
        runSeq,
        objective: "(detached — adopted after restart)",
        startedAt: Date.now(),
        finishedAt: Date.now(),
        status: ok ? "ok" : "failed",
      });
    },
    onSkip: ({ sessionId, reason }) => process.stderr.write(`[subagent] adoption skipped for ${sessionId}: ${reason}\n`),
    onUsage: (info) => recordAdoptedUsage(host, info),
  }).catch(() => undefined);
}

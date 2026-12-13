import {
  createSession,
  defaultAgentFactory,
  deriveReplayScript,
  deriveToolResultReplayFixture,
  applyReplayOverrides,
  ScriptedReplayProvider,
  type CodepilotConfig,
  type Event,
  type ReplayScript,
  type ReplaySidecar,
  type StepPolicy,
} from "@codepilot/core";
import type { EvalTask } from "../plan.js";
import { mapSessionEvents, SessionHostRunner, usageFromEvents } from "./sessionHost.js";

export interface LogReplayRunnerOptions {
  events: readonly Event[];
  sidecar?: ReplaySidecar;
  model?: string;
  config?: CodepilotConfig;
  policies?: readonly StepPolicy[];
  toolMode?: "live" | "fixture";
}

export function replayScriptFromEvents(
  events: readonly Event[],
  sidecar?: ReplaySidecar,
): ReplayScript {
  return applyReplayOverrides(deriveReplayScript(events), sidecar);
}


/** Session runner whose provider calls come from a durable session log. */
export function createLogReplaySessionHostRunner(opts: LogReplayRunnerOptions): SessionHostRunner {
  const script = replayScriptFromEvents(opts.events, opts.sidecar);
  return new SessionHostRunner(async (workspaceDir) => {
    const provider = new ScriptedReplayProvider(script, { model: opts.model });
    const session = await createSession({
      cwd: workspaceDir,
      config: {
        permissionMode: "yolo",
        ...opts.config,
      },
      ...(opts.model ? { model: opts.model } : {}),
      provider,
      pluginRuntimes: false,
      ...(opts.toolMode === "fixture"
        ? { toolResultReplay: deriveToolResultReplayFixture(opts.events) }
        : {}),
      ...(opts.policies
        ? {
            agentFactory: (factoryOpts: Parameters<typeof defaultAgentFactory>[0]) =>
              defaultAgentFactory({ ...factoryOpts, policies: opts.policies }),
          }
        : {}),
    });
    return {
      async runPrompt(prompt: string) {
        const started = Date.now();
        await session.turns.prompt(prompt);
        const events = session.history.getEvents();
        return {
          transcript: mapSessionEvents(events),
          usage: { ...usageFromEvents(events), durationMs: Date.now() - started },
        };
      },
      async dispose() {
        await session.lifecycle.dispose();
      },
    };
  });
}

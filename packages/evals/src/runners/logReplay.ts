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
import { SessionHostRunner } from "./sessionHost.js";

export interface LogReplayRunnerOptions {
  events: readonly Event[];
  sidecar?: ReplaySidecar;
  model?: string;
  config?: CodepilotConfig;
  policies?: readonly StepPolicy[];
  toolMode?: "live" | "fixture";
}

export function replayScriptFromEvents(events: readonly Event[], sidecar?: ReplaySidecar): ReplayScript {
  return applyReplayOverrides(deriveReplayScript(events), sidecar);
}

/** Session runner whose provider calls come from a durable session log. */
export function createLogReplaySessionHostRunner(opts: LogReplayRunnerOptions): SessionHostRunner {
  const script = replayScriptFromEvents(opts.events, opts.sidecar);
  return new SessionHostRunner("log-replay", (workspaceDir) =>
    createSession({
      cwd: workspaceDir,
      config: { permissionMode: "yolo", ...opts.config },
      ...(opts.model ? { model: opts.model } : {}),
      provider: new ScriptedReplayProvider(script, {
        ...(opts.model !== undefined ? { model: opts.model } : {}),
      }),
      pluginRuntimes: false,
      ...(opts.toolMode === "fixture" ? { toolResultReplay: deriveToolResultReplayFixture(opts.events) } : {}),
      ...(opts.policies
        ? (() => {
            const policies = opts.policies;
            return {
              agentFactory: (factoryOpts: Parameters<typeof defaultAgentFactory>[0]) =>
                defaultAgentFactory({
                  ...factoryOpts,
                  ...(policies ? { policies } : {}),
                }),
            };
          })()
        : {}),
    }),
  );
}

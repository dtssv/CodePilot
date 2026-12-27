/** Temporary workspace + session plumbing shared by offline evals. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type CodepilotConfig, createSession, defaultAgentFactory, type StepPolicy } from "@codepilot/core";

export interface FixtureFile {
  path: string;
  content: string;
}

export interface TempWorkspace {
  dir: string;
  cleanup(): void;
}

export function createTempWorkspace(prefix: string, files: readonly FixtureFile[] = []): TempWorkspace {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  for (const file of files) {
    const target = path.join(dir, file.path);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, file.content, "utf8");
  }
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export interface OfflineSessionOptions {
  cwd: string;
  provider: Parameters<typeof createSession>[0]["provider"];
  config?: CodepilotConfig | undefined;
  policies?: readonly StepPolicy[] | undefined;
  model?: string | undefined;
  onAskUser?: Parameters<typeof createSession>[0]["onAskUser"];
}

export function openOfflineSession(opts: OfflineSessionOptions) {
  const policyFactory = opts.policies
    ? (factoryOpts: Parameters<typeof defaultAgentFactory>[0]) =>
        defaultAgentFactory({
          ...factoryOpts,
          policies: opts.policies,
        })
    : undefined;
  return createSession({
    cwd: opts.cwd,
    config: {
      permissionMode: "yolo",
      sandbox: { mode: "off" },
      autoCompact: false,
      autoMemoryEnabled: false,
      ...opts.config,
    },
    model: opts.model ?? "mock-model",
    provider: opts.provider,
    pluginRuntimes: false,
    ...(opts.onAskUser ? { onAskUser: opts.onAskUser } : {}),
    ...(policyFactory ? { agentFactory: policyFactory } : {}),
  });
}

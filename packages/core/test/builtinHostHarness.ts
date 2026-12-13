// Shared harness for driving registerSessionBuiltins in tests: a mock
// BuiltinHost whose moving parts are inert (in-memory sinks, no-op hooks,
// off-sandbox) but whose registry wiring is the real production path.
// Tests that enumerate or gate-check built-in tools must derive their truth
// from production registration — hand-maintained tool lists in test files
// drift silently when registration changes.

import { join } from "node:path";
import { ToolRegistry, type ToolDef } from "@codepilot/toolkernel/types.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { registerSessionBuiltins, type BuiltinHost } from "../src/session/session-builtins.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";

export function registerBuiltinsForTest(
  config: Partial<CodepilotConfig>,
  cwd: string,
): { registry: ToolRegistry; tools: ToolDef[] } {
  const registry = new ToolRegistry();
  const host = {
    id: "builtin-harness",
    cwd,
    toolRegistry: registry,
    config: config as CodepilotConfig,
    mode: "code",
    model: "test-model",
    events: [],
    autoAcceptModeSuggestions: false,
    permissionEngine: {
      sessionRuleSnapshot: () => ({ allow: [], deny: [], ask: [] }),
    },
    sandboxResolution: resolveSandbox({ mode: "off" }, cwd),
    sandbox: {
      expandWritablePath: async (dir: string) => dir,
      addDeliveryRoot: () => undefined,
    },
    history: { getEvents: () => [] },
    introspection: { getMcpManager: () => null },
    compaction: { clearWorkingContext: async () => false },
    deliveryRoots: [],
    artifacts: { rootDir: join(cwd, ".artifacts") },
    customAgents: new Map(),
    postWrite: { run: async () => undefined },
    hooks: { run: async () => undefined },
    redactPatterns: [],
    backgroundSubagents: { onCompletion: () => undefined },
    skillToolHandle: null,
    lspManager: null,
    lastPlanSlug: null,
    clearWorkingContext: async () => false,
    expandWritablePath: async (dir: string) => dir,
    addDeliveryRoot: () => undefined,
    getEvents: () => [],
    deliverBackgroundCompletion: () => undefined,
    wireHookResolvers: () => undefined,
  } as unknown as BuiltinHost;
  registerSessionBuiltins(host);
  const tools = registry
    .names()
    .map((n) => registry.get(n))
    .filter((t): t is ToolDef => t !== undefined);
  return { registry, tools };
}

/** Config with every registration gate open: harness bridge, an MCP server,
 * media endpoints, lazy plugin discovery without deferred wire. The maximal
 * built-in surface — anything not registered under this config is never a
 * production built-in. */
export const MAX_GATE_CONFIG: Partial<CodepilotConfig> = {
  enableHarnessBridge: true,
  mcpServers: { srv: { command: "x", args: [] } },
  imageGen: { baseURL: "http://localhost", apiKey: "k" },
  videoGen: { baseURL: "http://localhost", apiKey: "k" },
  pluginToolDiscovery: "lazy",
  codeMode: { deferredWire: false },
} as unknown as Partial<CodepilotConfig>;

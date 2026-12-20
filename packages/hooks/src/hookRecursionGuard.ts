// Agent-hook recursion guard. Agent-type hooks spawn sub-agents whose tool
// calls flow back through the same engine; an agent hook matching those
// nested calls would spawn again without bound. The guard is async-context
// scoped rather than a global counter: everything the hook-spawned execution
// awaits inherits the context, while independent concurrent hook executions
// outside the spawning chain keep a clean context and run normally.

import { AsyncLocalStorage } from "node:async_hooks";

interface HookExecutionContext {
  insideAgentHook: boolean;
}

const storage = new AsyncLocalStorage<HookExecutionContext>();

/** Run `fn` in a context marking the execution as inside an agent hook. The
 * context propagates through everything the execution awaits — including the
 * hook-spawned sub-agent's entire run — without any plumbing through the
 * sub-agent machinery. */
export function runInsideAgentHook<T>(fn: () => T): T {
  const existing = storage.getStore();
  if (existing?.insideAgentHook) return fn();
  return storage.run({ insideAgentHook: true }, fn);
}

/** True when the current async execution descends from an agent hook. */
export function isInsideAgentHook(): boolean {
  return storage.getStore()?.insideAgentHook === true;
}

// code_mode agents.start() workers: multi-turn sub-agent conversations driven
// from inside a script. A worker is a stateful facade over the one-shot
// SubagentRunner — the first ask() runs fresh, later asks ride the runner's
// own resume machinery (resumeSessionId + continueText), so conversation
// continuation uses the same battle-tested transcript path as turn-budget
// continuations instead of new machinery.

import type { SubagentRunner } from "./task.js";

interface WorkerStartOptions {
  agent?: string | undefined;
  model?: string | undefined;
}

interface WorkerState {
  id: string;
  cwd: string;
  agentType?: string | undefined;
  model?: string | undefined;
  depth: number;
  sessionId?: string | undefined;
  closed: boolean;
  /** FIFO chain: asks serialize so the worker's transcript order matches
   * invocation order even under Promise.all fan-in from the script. */
  queue: Promise<unknown>;
  abort?: AbortController | undefined;
}

/** Parse a schema-bound conclusion the same way agent() does: the runner
 * wraps structured results in a json fence; scripts get the parsed value. */
function parseConclusion(conclusion: string, hasSchema: boolean): unknown {
  if (!hasSchema) return conclusion;
  const fence = /```json\s*([\s\S]*?)```/.exec(conclusion);
  const text = fence ? fence[1]! : conclusion;
  return JSON.parse(text.trim());
}

interface CodeModeWorkerRegistry {
  start(options: WorkerStartOptions | undefined, cwd: string, depth: number): Promise<string>;
  ask(id: string, prompt: string, options?: Record<string, unknown>): Promise<unknown>;
  close(id: string): Promise<void>;
  /** Abort every in-flight ask and seal all workers — script completion must
   * not leak running sub-agents. */
  closeAll(): Promise<void>;
}

export function createWorkerRegistry(
  getRunner: () => SubagentRunner | undefined,
  getAdmission?: () => import("./subagentAdmission.js").SubagentAdmission | undefined,
): CodeModeWorkerRegistry {
  const workers = new Map<string, WorkerState>();
  let seq = 0;

  function resolve(id: string): WorkerState {
    const w = workers.get(id);
    if (!w) throw new Error(`agents: unknown or closed worker "${id}"`);
    return w;
  }

  async function runAsk(w: WorkerState, prompt: string, schema?: Record<string, unknown>): Promise<unknown> {
    const runner = getRunner();
    if (!runner) throw new Error("agents: no sub-agent runner is wired in this session");
    if (w.closed) throw new Error("agents: worker is closed");
    const controller = new AbortController();
    w.abort = controller;
    const admission = getAdmission?.();
    const admitted = admission?.admit({
      via: "code_mode",
      count: 1,
      depth: Math.max(0, w.depth - 1),
      atomic: true,
      signal: controller.signal,
    });
    if (admitted && !admitted.ok) throw new Error(admitted.reason);
    try {
      const first = w.sessionId === undefined;
      const run = () =>
        runner.run({
          objective: first ? prompt : "",
          cwd: w.cwd,
          ...(w.agentType ? { agentType: w.agentType } : {}),
          ...(w.model ? { model: w.model } : {}),
          ...(schema ? { outputSchema: schema } : {}),
          depth: w.depth,
          signal: controller.signal,
          ...(first ? {} : { resumeSessionId: w.sessionId, continueText: prompt }),
        });
      const res = admission
        ? await admission.semaphore.withPermit(run, {
            signal: controller.signal,
          })
        : await run();
      if (!res.sessionId && first) throw new Error("agents: worker run produced no session id");
      if (first) w.sessionId = res.sessionId;
      if (!res.ok) throw new Error("agents: worker turn finished without a usable result");
      return parseConclusion(res.conclusion, schema !== undefined);
    } finally {
      if (admitted?.ok) admitted.lease.release();
      if (w.abort === controller) w.abort = undefined;
    }
  }

  return {
    async start(options, cwd, depth) {
      const ALLOWED = new Set(["agent", "model"]);
      for (const key of Object.keys(options ?? {})) {
        if (!ALLOWED.has(key)) {
          throw new Error(`agents.start(): unsupported option "${key}" — supported: agent, model`);
        }
      }
      const id = `w${++seq}`;
      workers.set(id, {
        id,
        cwd,
        ...(typeof options?.agent === "string" ? { agentType: options.agent } : {}),
        ...(typeof options?.model === "string" ? { model: options.model } : {}),
        depth,
        closed: false,
        queue: Promise.resolve(),
      });
      return id;
    },

    async ask(id, prompt, options) {
      if (typeof prompt !== "string" || prompt.trim().length === 0) {
        throw new Error("worker.ask(prompt) requires a non-empty prompt string");
      }
      const ALLOWED = new Set(["schema"]);
      for (const key of Object.keys(options ?? {})) {
        if (!ALLOWED.has(key)) {
          throw new Error(`worker.ask(): unsupported option "${key}" — supported: schema`);
        }
      }
      const w = resolve(id);
      const schema = options?.schema as Record<string, unknown> | undefined;
      // Chain onto the worker's FIFO: this ask starts only after every prior
      // ask settles, and the chain never rejects (a failed turn must not
      // deadlock later ones).
      const turn = w.queue.catch(() => undefined).then(() => runAsk(w, prompt, schema));
      w.queue = turn;
      return turn;
    },

    async close(id) {
      const w = workers.get(id);
      if (!w) return;
      w.closed = true;
      w.abort?.abort();
      workers.delete(id);
    },

    async closeAll() {
      for (const w of workers.values()) {
        w.closed = true;
        w.abort?.abort();
      }
      workers.clear();
    },
  };
}

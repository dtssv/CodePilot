// Tool framework. Tools declare a JSON schema, a permission tier and an
// async execute function. The agent loop invokes them with parsed input.

import type { z } from "zod";
import { zodToJsonSchema as zodToJsonSchemaLib } from "zod-to-json-schema";
import type { ContentBlock } from "@codepilot/contracts/blocks.js";
import type { QuestionRequest, QuestionAnswers } from "@codepilot/contracts/permissions.js";
import type { ResolvedSandbox } from "@codepilot/contracts/sandbox.js";
import { invalidateProviderToolDef } from "./schemaCacheMemo.js";
import { createRegistrationHandle } from "@codepilot/contracts/registration.js";

export type { PermissionLevel } from "@codepilot/contracts/permissions.js";
import type { PermissionLevel } from "@codepilot/contracts/permissions.js";
import type { ToolPermissionDomain } from "@codepilot/contracts/toolDescriptor.js";

export interface ToolContext {
  cwd: string;
 /** The telemetry span of this tool call — causal parent for any spans the
  * implementation spawns (sub-agent trees join the session trace through it). */
  span?: import("@codepilot/telemetry/telemetry.js").Span;
 /** Identity of the running session / sub-agent. Used to stamp ownership on
  * background jobs so `write_stdin` cannot write to a job started by a
  * DIFFERENT session that happens to share this cwd (parallel sub-agents on a
  * fallback shared cwd). Absent in minimal contexts → no ownership checks. */
  sessionId?: string;
  signal?: AbortSignal;
 /** Stash helper to spill large tool outputs to disk. */
  artifact(blob: string | Uint8Array, hint?: string): Promise<string>;
 /** Resolve an artifact reference back to its contents. */
  readArtifact(ref: string): Promise<string>;
 /**
 * Active sandbox policy. File tools MUST call `assertPathAllowedAsync`
 * before any I/O; bash wraps commands via `wrapCommand`. Optional so
 * test harnesses can construct minimal contexts (absent = mode "off").
 */
  sandbox?: ResolvedSandbox;
 /**
 * Structured user-question channel (ask_user_question / plan_done).
 * Absent in headless sessions — tools must degrade gracefully.
 */
  askUser?: (req: QuestionRequest) => Promise<QuestionAnswers>;
 /**
 * Persistent shell for foreground `bash` calls, so `cd`, `export`, and
 * background jobs persist across calls. Absent in test harnesses.
 */
  /** Reserved — no built-in tool reads this today (bash uses a dedicated child
   * so timeout can detach). Session may still own a PersistentShell for future use. */
  persistentShell?: { run(command: string, opts: { timeout?: number; signal?: AbortSignal }): Promise<import("@codepilot/sandbox/persistentShell.js").PersistentShellResult> };
 /**
 * LSP / language-server diagnostics provider (host-supplied). When
 * present, the `diagnostics` tool reads from it; otherwise the tool
 * reports that diagnostics are unavailable and suggests `bash`.
 */
  diagnosticsProvider?: import("@codepilot/contracts/diagnostics.js").DiagnosticsProvider;
 /**
 * The session's resolved config (read-only). Tools that need
 * config-driven behaviour (e.g. web_fetch's per-domain allowlist) read
 * from here. Optional so minimal test contexts still type-check.
 */
  config?: import("@codepilot/contracts/config.js").CodepilotConfig;
 /** Current sub-agent nesting depth (0 at top level). The `task` tool
 * refuses to spawn beyond the configured max depth to prevent
 * unbounded recursion. */
  subagentDepth?: number;
 /**
   * Side channel for auxiliary session events (e.g. `team_message`).
   * Bypasses the provider transcript so a tool can narrate internal work
   * without spending model context. Absent in minimal contexts.
   */
  emitEvent?: (e: import("@codepilot/contracts/events.js").Event) => void | Promise<void>;
  /** Id of the tool call being executed (lets `task` tag sub-agent events). */
  toolCallId?: string;
  /**
   * Edit-triggered deeper-subtree instruction injection (session-owned).
   * Write-class tools call this after a successful mutation with the
   * ancestor-chain instruction files governing the edited path; it returns
   * the subset the model has NOT seen — neither startup-loaded nor already
   * injected — and atomically marks them injected so repetition is impossible.
   * Absent in minimal contexts → no injection (feature off, not error).
   */
  consumeUnsurfacedInstructions?: (absPaths: string[]) => Promise<string[]> | string[];
  /** Failure-driven sandbox escalation adjudication (wired by the agent layer
   * where the permission engine, escalation classifier, and human prompt
   * channel live). bash invokes this ONLY after a command genuinely failed
   * because of the OS jail; the verdict decides whether a jail-widened retry
   * runs inside the same tool call. Absent → no retry (advice text only). */
  evaluateSandboxEscalation?: (req: {
    command: string;
    denialKind: "network" | "write" | "other";
    outputEvidence: string;
  }) => Promise<{ approved: boolean; source: string; reason?: string }>;
  /**
   * Directories where intentional project deliverables should land for this
   * task (defaults to cwd; extended from path tokens in user prompts).
   * Distinct from sandbox writable roots.
   */
  deliveryRoots?: string[];
  /** Session scratch dir — exempt from delivery-root write guard. */
  scratchDir?: string;
  /** Project state root (~/.codepilot/projects/<hash>/) — also exempt. */
  projectStateDir?: string;
  /** Add a delivery root mid-turn after the user approves an out-of-root write. */
  addDeliveryRoot?: (dir: string) => void | Promise<void>;
  /**
   * Expand OS-sandbox writable roots (same as permission "Allow folder").
   * When the user approves a delivery-root add, call this too — otherwise
   * Seatbelt/bwrap still blocks the write even though delivery roots grew.
   */
  expandSandboxWritable?: (
    dir: string,
    opts: { persist: boolean; persistScope?: "repo" | "user" },
  ) => Promise<void> | void;
  /**
   * File-observation store (staleness guard for blind replaces). Read tools
   * call `observeFile` after a read; blind writers (`write_file`, notebook)
   * call `checkFileFresh` before mutating. Surgical editors (`edit_file`,
   * apply_patch Update) skip it — live-disk match is the gate. Optional.
   */
  observeFile?: (
    absPath: string,
    stat: { mtimeMs: number; size: number },
    contentHash?: string,
    readWindow?: import("@codepilot/workspace/fsObservation.js").ReadWindow,
  ) => void;
  /** True when `read_file` can skip re-reading (same path+window, still fresh). */
  isUnchangedRead?: (
    absPath: string,
    window: import("@codepilot/workspace/fsObservation.js").ReadWindow,
    currentStat: { mtimeMs: number; size: number },
  ) => boolean;
  checkFileFresh?: (
    absPath: string,
    currentStat: { mtimeMs: number; size: number } | null,
    currentContentHash?: string,
    opts?: import("@codepilot/workspace/fsObservation.js").CheckFreshOptions,
  ) => import("@codepilot/workspace/fsObservation.js").FreshnessResult;
  reobserveFile?: (
    absPath: string,
    stat: { mtimeMs: number; size: number },
    contentHash?: string,
  ) => void;
  /** True when the file's earlier read was dropped during context compaction and has not been re-read yet. */
  isCompactedDroppedPath?: (absPath: string) => boolean;
  /** Run after a successful write: configured formatters, then new
   * language-server errors. Returns a note for the tool result ("" if none). */
  postWrite?: import("@codepilot/workspace/postWrite.js").PostWrite;
  /** Nested runner for `code_mode` helpers and `tools.call`. Set by the agent
   * loop → full permission + hooks path (`executeLeafTool`). Absent in minimal
   * tests → helpers fall back to direct execute (mutating helpers refuse when
   * sandbox mode is off). */
  callDeferredTool?: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<ToolResult>;
  /** Host-mediated discovery activation. The host decides which names are
   * eligible, records the decision durably when sessions persist, and returns
   * the names whose exposure upgrade was accepted. The current in-flight wire
   * never changes; accepted tools join the provider tools array on a later
   * turn. Absent in minimal contexts → discovery remains informational. */
  activateDiscoveredTools?: (names: readonly string[]) => Promise<string[]>;
  /** Collaboration mode for nested deferred calls / mode deny. */
  agentMode?: import("@codepilot/contracts/modes.js").AgentMode;
}

export interface ToolResult {
 /** Required plain-text content (sent back to the model as a tool_result). */
  content: string;
  isError?: boolean;
 /** Caller-facing structured payload for programmatic consumers (SDK,
  * nested `tools.call`, team merging). Never serialized into the model
  * transcript — the model only ever sees `content`. When the tool declares
  * `outputSchema`, this is validated against it at the execution boundary. */
  structuredContent?: unknown;
 /** Optional reference to a file on disk holding larger content. */
  artifactRef?: string;
 /** Optional structured blocks for richer UI use; not required. */
  blocks?: ContentBlock[];
 /** Optional images returned by image-capable tools (e.g. read_image).
 * The agent loop emits them alongside the tool_result as image content
 * blocks so a multimodal model can see them. Non-multimodal models
 * simply never receive them (provider strips unsupported blocks). */
  images?: { mediaType: string; base64: string; fileName?: string; displayOnly?: boolean }[];
}

export type ToolInterruptBehavior = "cancel" | "block";
export type ToolInterruptTermination = "cooperative" | "terminating";

export interface ToolInterruptContract {
  /** `cancel` receives the abort signal on interruption; `block` finishes without it. */
  behavior?: ToolInterruptBehavior;
  /** `terminating` means the implementation tears down the external work it started. */
  termination?: ToolInterruptTermination;
  /** Maximum time the caller waits for the interrupted call to settle before sealing outcome-unknown. */
  graceMs?: number;
}

export interface EffectiveToolInterruptContract {
  behavior: ToolInterruptBehavior;
  termination: ToolInterruptTermination;
  graceMs: number;
}

/** User-stop grace for ordinary asynchronous tools. Process-backed tools declare a longer one. */
export const DEFAULT_TOOL_INTERRUPT_GRACE_MS = 1_000;

/** Effective interruption contract: cancellable and cooperative unless the tool declares otherwise. */
export function effectiveToolInterrupt(
  tool: Pick<ToolDef, "interrupt"> | undefined,
): EffectiveToolInterruptContract {
  return {
    behavior: tool?.interrupt?.behavior ?? "cancel",
    termination: tool?.interrupt?.termination ?? "cooperative",
    graceMs: tool?.interrupt?.graceMs ?? DEFAULT_TOOL_INTERRUPT_GRACE_MS,
  };
}

/**
 * Whether an interrupted in-flight call may be re-issued on resume.
 * - `safe`: read/network — idempotent; resume may retry
 * - `never`: write/execute — do not guess; verify state first
 * Omit → derived from {@link PermissionLevel} (`read`/`network` → safe).
 */
export type ToolReplayPolicy = "safe" | "never";

/** Default replay policy from the tool's permission tier. */
export function defaultReplayPolicy(permission: PermissionLevel): ToolReplayPolicy {
  return permission === "read" || permission === "network" ? "safe" : "never";
}

/** Effective replay policy for a tool def (explicit override or permission default). */
export function effectiveReplayPolicy(
  tool: Pick<ToolDef, "permission" | "replay"> | undefined,
): ToolReplayPolicy {
  if (!tool) return "never";
  return tool.replay ?? defaultReplayPolicy(tool.permission);
}

/** Model-facing validation-failure text. Beyond the issue list, the keys the
 * call actually carried are named: a mistyped key (`comand` for `command`)
 * is invisible in the issues alone — zod reports the missing required key
 * but never the typo that holds the value, so without the sent-keys line the
 * model re-issues the same misspelling. Keys only, never values, which can
 * be large or sensitive. */
export function invalidInputContent(
  toolName: string,
  issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>,
  input: unknown,
): string {
  const list = issues
    .slice(0, 5)
    .map((i) => `  - ${i.path.join(".") || "<root>"}: ${i.message}`)
    .join("\n");
  let sentLine = "";
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    const keys = Object.keys(input as Record<string, unknown>);
    if (keys.length > 0) {
      const shown = keys.slice(0, 8).join(", ");
      sentLine = `\nsent keys: ${shown}${keys.length > 8 ? `, …+${keys.length - 8} more` : ""}`;
    }
  }
  return `invalid arguments for tool ${toolName}:\n${list}${sentLine}\nFix the arguments and call the tool again.`;
}

/** Validate `result.structuredContent` against the tool's `outputSchema`.
 * Returns the result unchanged when no schema is declared or nothing
 * structured is carried; a schema violation becomes a tool error. */
export function validateToolOutput(
  tool: Pick<ToolDef, "name" | "outputSchema">,
  result: ToolResult,
): ToolResult {
  if (!tool.outputSchema || result.structuredContent === undefined) return result;
  const check = tool.outputSchema.safeParse(result.structuredContent);
  if (check.success) return result;
  const issues = check.error.issues
    .slice(0, 5)
    .map((i) => `  - ${i.path.join(".") || "<root>"}: ${i.message}`)
    .join("\n");
  return {
    content: `tool ${tool.name} returned structuredContent violating its outputSchema:\n${issues}`,
    isError: true,
  };
}

/** Method-style bivariance so a narrower input schema stays assignable to
 * ToolDef<ZodTypeAny> — same trick concurrencySafe gets from method syntax. */
export type BivariantTimeout<S extends z.ZodTypeAny> = {
  bivarianceHack(input: z.infer<S>): number | undefined;
}["bivarianceHack"];

export interface ToolDef<S extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  description: string;
  inputSchema: S;
  permission: PermissionLevel;
  /** How an interruption may stop this call and how long its cleanup may take. */
  interrupt?: ToolInterruptContract;
  /**
   * Normalize model-produced argument shapes before validation, permission
   * checks, and execution. Implementations must be conservative: unknown or
   * malformed values are returned unchanged so schema validation reports the
   * original problem.
   */
  prepareArguments?(raw: unknown): unknown;
  /**
   * Optional schema for `ToolResult.structuredContent`. Opting in is a
   * contract: a result whose structured payload fails validation is
   * surfaced as a tool error, so a malformed channel is caught in tests
   * instead of silently reaching programmatic callers.
   */
  outputSchema?: z.ZodTypeAny;
  /**
   * Wall-clock budget for one execute call. Number = fixed budget; function =
   * input-dependent (mirroring {@link ToolDef.concurrencySafe}); undefined
   * return means unbounded for that input. The kernel enforces it uniformly:
   * on expiry the call's signal is aborted (cooperative cancellation reaches
   * the tool through `ctx.signal`) and after the interrupt grace window the
   * call surfaces a structured `timeout` tool error — a late success no
   * longer counts, the run exceeded its contracted budget. Tools must wire
   * `ctx.signal` into their own transports; per-tool hand-written timeout
   * timers are the duplication this replaces.
   */
  timeoutMs?: number | BivariantTimeout<S>;
  execute(input: z.infer<S>, ctx: ToolContext): Promise<ToolResult>;
  /**
   * When set, overrides the permission-level parallel rule for this call.
   * Return true only when the call is safe to run concurrently with other
   * tools in the same turn. Fail-closed: throw/undefined → exclusive.
   * Default (omit): `read` / `network` parallelize; `write` / `execute` do not.
   *
   * Tool-author obligation: the permission tier is about what the user
   * approves, not about scheduling. A `read`-tier tool that mutates shared
   * session control state, user-interaction ordering, or a shared cursor or
   * registry MUST declare `concurrencySafe: () => false` with a one-line
   * comment naming the mutated state. Pure reads rely on the tier default.
   * Hidden file writes must be atomic or serialized internally — overlapping
   * `network` calls are the common case that breaks a naive cache write.
   * `core/test/toolContractMatrix.test.ts` snapshots every built-in tool's
   * posture; a change there is a reviewed audit decision, not noise.
   */
  concurrencySafe?(input: z.infer<S>): boolean;
  /**
   * Soft cap (chars) before this tool spills output to an artifact via
   * {@link spillHeadTail}. Omit → shared {@link ARTIFACT_THRESHOLD}.
   */
  spillThreshold?: number;
  /**
   * Crash-resume replay policy. Default: `read`/`network` → `safe`, else
   * `never`. Sealing and Continue use this to decide whether re-issue is OK.
   */
  replay?: ToolReplayPolicy;
  /**
   * Wire exposure self-declaration. `"direct"` rides the provider `tools[]`
   * array when deferred wire is active; absent / `"deferred"` stays reachable
   * only through code_mode discovery (`tools.search` / `tools.call`). The wire
   * policy evaluates this field — plugins are always deferred regardless of
   * what they declare (trust invariant), MCP tools carry the exposure their
   * server/tool config resolved to.
   */
  exposure?: "direct" | "deferred" | "directModelOnly" | "deferredModelOnly" | "codeModeOnly" | "hidden";
  /**
   * Permission-target domain self-declaration. The permission engine consumes
   * this as metadata only — it can start or shape adjudication, never grant
   * authority by itself. Path domains may opt into stream-time prechecking;
   * the sealed complete input remains authoritative.
   */
  permissionDomain?: ToolPermissionDomain;
  /** Origin of the tool. Builtins omit this (treated as builtin for cache sort). */
  source?: "builtin" | "mcp" | "plugin";
  /**
   * Container tool: its own call runs no side effect, it only issues other tool
   * calls (`code_mode` → `ctx.callDeferredTool` → `executeLeafTool`, which
   * re-runs mode + permission + hooks per nested call). The permission engine
   * therefore does not prompt for the container itself — asking would stack an
   * uninformative prompt on top of the per-call approvals. `deny` / `ask` rules
   * and every safety floor still apply to the container name, and only set this
   * when every nested call really does go through the permission path.
   */
  container?: boolean;
  /** For `source: "mcp"`: the server + original tool name + raw JSON schema,
   * used by the `mcp` meta-tool to describe/call it on demand. `destructiveHint`
   * is the server's SELF-REPORTED "this may perform destructive updates" flag;
   * the permission engine uses it only to make approval stricter (ask instead
   * of silently allowing a network-tier MCP call) — never to grant privilege. */
  mcpMeta?: {
    server: string;
    toolName: string;
    jsonSchema: unknown;
    destructiveHint?: boolean;
  };
  /** For `source: "plugin"`: trusted host-derived plugin identity. */
  pluginMeta?: {
    pluginName: string;
  };
  /**
   * For `network`-tier tools: the hosts this call will contact, so the
   * permission policy can approve by domain (a pre-approved GET host runs,
   * anything else asks; `<tool>(domain:…)` rules and grants match `hosts[0]`).
   * Return undefined when the target cannot be determined (→ ask). Must be
   * pure and cheap — it runs on every preflight. `cfg` carries the session's
   * search configuration (provider / endpoint decide the contacted host).
   */
  networkTarget?(
    input: z.infer<S>,
    cfg?: { webSearch?: import("@codepilot/contracts/config.js").WebSearchConfig },
  ): import("@codepilot/permissions/networkDomains.js").NetworkTarget | undefined;
  /**
   * Input-aware semantic permission refinement. Runs before schema validation
   * on prepared input, so `unknown` is deliberate: narrow with `inputSchema`
   * inside the implementation when needed. The result can only tighten the
   * generic permission matrix (`ask`/`deny`); there is no semantic `allow`
   * that could bypass rules, safety floors, sandbox, or network policy. Must
   * be pure, cheap, synchronous, and total over malformed input.
   */
  checkPermissions?(
    input: unknown,
    ctx: import("@codepilot/contracts/toolDescriptor.js").ToolPermissionCheckContext,
  ): import("@codepilot/contracts/toolDescriptor.js").ToolPermissionRefinement | undefined;
}

/**
 * Convert a Zod schema to JSON Schema via `zod-to-json-schema` (`openApi3`
 * target: additionalProperties false, inlined, `$schema` dropped), then
 * convert draft-04 boolean exclusive bounds to numeric draft-2020-12 form.
 */
export function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const out = zodToJsonSchemaLib(schema, {
    target: "openApi3",
    $refStrategy: "none",
  }) as Record<string, unknown>;
  delete out.$schema;
  normalizeExclusiveBounds(out);
  return out;
}

/**
 * Rewrite draft-04 boolean exclusive bounds to numeric draft-2020-12 form
 * (OpenAI/GLM): `{min: X, exclusiveMin: true}` → `{exclusiveMin: X}`;
 * a redundant `exclusive*: false` is dropped.
 */
function normalizeExclusiveBounds(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) normalizeExclusiveBounds(item);
    return;
  }
  if (!node || typeof node !== "object") return;
  const o = node as Record<string, unknown>;

  for (const [bound, excl] of [
    ["minimum", "exclusiveMinimum"],
    ["maximum", "exclusiveMaximum"],
  ] as const) {
    if (typeof o[excl] === "boolean") {
      if (o[excl] === true && typeof o[bound] === "number") {
        o[excl] = o[bound];
        delete o[bound];
      } else {
        // `false` (or no paired numeric bound) → the boolean is noise; drop it.
        delete o[excl];
      }
    }
  }

  for (const key of Object.keys(o)) {
    if (key === "exclusiveMinimum" || key === "exclusiveMaximum") continue;
    normalizeExclusiveBounds(o[key]);
  }
}

export class ToolRegistry {
  private tools = new Map<string, ToolDef>();

 /** Register a tool and return the unified teardown handle. Disposing the
   * handle removes the tool only while the registry still holds THIS exact
   * registration — a same-name re-registration belongs to a newer handle, so
   * a stale dispose never kills the replacement (ordering matrix pinned in
   * toolkernel/test/registrationOrdering.test.ts). Callers that never tear
   * down (built-ins) may ignore the return. */
  register<S extends z.ZodTypeAny>(tool: ToolDef<S>): import("@codepilot/contracts/registration.js").RegistrationHandle {
    const stored = tool as unknown as ToolDef;
    this.tools.set(tool.name, stored);
    return createRegistrationHandle(() => {
      if (this.tools.get(stored.name) === stored) {
        this.tools.delete(stored.name);
        invalidateProviderToolDef(stored.name);
      }
    });
  }

 /** Remove a tool by name. Returns true if it was present. Used when an MCP
   * server announces a tool-list change and its old tools must be dropped
   * before the new set is re-registered. Also drops the provider-schema memo
   * so a re-register does not reuse a stale compacted schema. */
  unregister(name: string): boolean {
    const gone = this.tools.delete(name);
    if (gone) invalidateProviderToolDef(name);
    return gone;
  }

  get(name: string): ToolDef | undefined {
    return this.tools.get(name);
  }

 /** Immutable-in-practice copy for one agent run (ToolSurface snapshot).
   * MCP `list_changed` re-registration mutates the SHARED registry mid-turn;
   * without a snapshot the model calls a tool whose v1 schema it was shown
   * while execution resolves the re-registered v2 definition — a wire/
   * execution coherence violation. The snapshot isolates the whole run:
   * execution, filtering, and the advertised union all read one frozen
   * table. Copy semantics suffice: turn code never mutates, and external
   * mutation lands on the shared registry, never on this copy. */
  snapshot(): ToolRegistry {
    const copy = new ToolRegistry();
    for (const tool of this.tools.values()) copy.register(tool);
    return copy;
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  all(): ToolDef[] {
    return [...this.tools.values()];
  }
}

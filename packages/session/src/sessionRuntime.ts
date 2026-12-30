// Agent runtime wiring: diagnostics chain, background notices, batch
// permissions, and hook resolvers.

import { type AgentDeps } from "@codepilot/agentloop/agent.js";
import { createSubagentRunner } from "./subagent/subagent.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event, SystemNoticeEvent } from "@codepilot/contracts/events.js";
import { isAlwaysGrant } from "@codepilot/contracts/permissionResolution.js";
import type { PermissionResolution, PermissionRequest } from "@codepilot/contracts/permissions.js";
import type { SessionOptions } from "@codepilot/contracts/session.js";
import type { HookEngine } from "@codepilot/hooks/hooks.js";
import type { McpManager } from "@codepilot/mcp/mcp.js";
import type { McpServerRequestHandler } from "@codepilot/mcp/mcpTypes.js";
import { chainDiagnostics } from "@codepilot/tools/diagnostics.js";
import type { BackgroundSubagentMeta } from "./tools/index.js";
import type { ToolRegistry } from "@codepilot/kernel/types.js";
import type { LspManager } from "@codepilot/workspace/lsp.js";
import { prepareCall } from "./sessionUtils.js";

type DiagnosticsProvider = SessionOptions["diagnosticsProvider"];

export type RuntimeHost = {
  providerOverride?: import("@codepilot/contracts/chatProvider.js").ChatProvider | undefined;
  cwd: string;
  config: CodepilotConfig;
  model: string;
  lspManager: LspManager | null;
  diagnosticsProvider: DiagnosticsProvider;
  onPermissionRequest?: ((req: PermissionRequest) => Promise<PermissionResolution>) | undefined;
  toolRegistry: ToolRegistry;
  setPendingPermissionWaiter(
    id: string,
    waiter: {
      tool: import("@codepilot/contracts/toolDescriptor.js").ToolPermissionDescriptor;
      input: unknown;
      resolve: (r: PermissionResolution) => void;
    },
  ): void;
  deletePendingPermissionWaiter(id: string): boolean;
  notify?(e: Event): void;
  permissionEngine?: { readonly policyVersion: number };
  setPendingAlwaysBasis?(
    basis: { toolName: string; input: unknown; escalation: boolean } | undefined,
  ): void;
  hooks: HookEngine;
  mcp: McpManager | null;
  mcpRequestHandler: McpServerRequestHandler | null;
  steerSystem(text: string): void;
  /** Persist an engine-generated notice for at-least-once runtime_context
   * delivery. Implementations dedupe by id and never turn it into user input. */
  emitSystemNotice(input: Omit<SystemNoticeEvent, "type">): void;
};

export function lspDiagnosticsTimeoutMs(host: Pick<RuntimeHost, "config">): number {
  return host.config.lsp?.diagnosticsTimeoutMs ?? 5000;
}

/** Host diagnostics (IDE) first; the session's own language servers answer
 * when the host can't (TUI, web, CLI). */
export function diagnosticsProviderChain(host: RuntimeHost): AgentDeps["diagnosticsProvider"] {
  const lsp = host.config.lsp?.diagnostics === false || !host.lspManager ? undefined : host.lspManager.provider(() => host.cwd, lspDiagnosticsTimeoutMs(host));
  return chainDiagnostics(host.diagnosticsProvider, lsp);
}

/**
 * Deliver a background sub-agent's one-time completion summary to the parent.
 * The notice is persisted as a durable system_notice and injected through
 * runtime_context: it lands in the current run when busy, or is picked up at
 * the start of the next turn when idle. A successful provider request carrying
 * its id is the delivery receipt, so restart/failure redelivers instead of
 * silently dropping the result. This is a single notice, not a chat channel —
 * to iterate with the sub-agent the model re-dispatches with
 * `continue_session_id`.
 */
export function deliverBackgroundCompletion(host: RuntimeHost, meta: BackgroundSubagentMeta): void {
  // Team members register quiet: the merged team entry delivers the
  // parent-facing completion — per-member notices would be noise.
  if (meta.quiet) return;
  const obj = meta.objective.length > 100 ? `${meta.objective.slice(0, 97)}…` : meta.objective;
  const summary = meta.summary ? `\n\n${meta.summary}` : "";
  const verb = meta.status === "interrupted" ? "was interrupted" : meta.status === "failed" ? "failed" : "finished";
  const text =
    `[background sub-agent ${meta.sessionId} ${verb}] objective: ${obj}` +
    `${summary}\n\n(To continue this sub-agent, dispatch task with ` +
    `continue_session_id: "${meta.sessionId}".)`;
  host.emitSystemNotice({
    id: `bg_${meta.runSeq}_${meta.sessionId}`,
    kind: "background_subagent_completion",
    text,
    subagentSessionId: meta.sessionId,
    subagentRunSeq: meta.runSeq,
    subagentStatus: meta.status,
  });
}

/**
 * Host permission handler wrapper that implements the pending-batch unlock:
 * tracks each in-flight prompt so that when one is answered always /
 * always-project / always-user (adding a session rule), the others are re-preflighted and
 * any now-allowed waiter auto-resolves. Falls back to the raw host handler
 * when none is configured.
 */
export function onPermissionRequestWithBatch(host: RuntimeHost, req: PermissionRequest): Promise<PermissionResolution> {
  const handler = host.onPermissionRequest;
  if (!handler) return Promise.resolve("deny" as PermissionResolution);
  const tool = host.toolRegistry.get(req.toolName);
  return new Promise<PermissionResolution>((resolve) => {
    let settled = false;
    const done = (r: PermissionResolution, auto = false): void => {
      if (settled) return;
      settled = true;
      host.deletePendingPermissionWaiter(req.requestId);
      if (
        !auto &&
        typeof r === "string" &&
        isAlwaysGrant(r) &&
        (req.sandboxEscalation === true || (req.alwaysProposal?.rules.length ?? 0) > 0)
      ) {
        host.setPendingAlwaysBasis?.({
          toolName: req.toolName,
          input: req.input,
          escalation: req.sandboxEscalation === true,
        });
      }
      resolve(r);
      if (auto) {
        // Unlocked by another Always grant rather than a human answer: emit
        // an ephemeral decision carrying the prompt id so clients/routers can
        // retire the now-unanswerable card. Without this, special-flow
        // prompts (e.g. failure-driven escalation) leave a stale card behind.
        host.notify?.({
          type: "permission_decision",
          invocationId: `prompt:${req.requestId}`,
          requestId: req.requestId,
          tool: req.toolName,
          decision: r === "deny" ? "deny" : "allow",
          source: "rule",
          scope: "session",
          reason: "auto-resolved by a covering allow grant",
          policyVersion: host.permissionEngine?.policyVersion ?? 0,
        } as Event);
      }
    };
    // Only track waiters we can re-preflight (need the ToolDef + input).
    if (tool) {
      host.setPendingPermissionWaiter(req.requestId, {
        tool,
        input: req.input,
        resolve: (r) => done(r, true),
      });
    }
    handler(req).then(
      (r) => done(r),
      () => done("deny" as PermissionResolution),
    );
  });
}

/**
 * Wire prompt/agent/MCP resolvers so Stop (and other) hooks can use
 * non-command handlers. Safe to call once builtins are registered.
 */
export function wireHookResolvers(host: RuntimeHost, subagentRunner: ReturnType<typeof createSubagentRunner> | undefined): void {
  // Remembered on the host so a reload-time engine rebind replays the same
  // resolvers — the runner instance is stable for the session's lifetime.
  (host as { hookSubagentRunner?: typeof subagentRunner | undefined }).hookSubagentRunner = subagentRunner;
  host.hooks.setResolvers({
    prompt: async (prompt, payload) => {
      const provider = host.providerOverride ?? prepareCall(host.config, "small").adapter;
      const model = host.config.smallModel ?? provider.smallModel ?? host.model;
      const body =
        `${prompt}\n\n` +
        `Respond with a single JSON object only, e.g. ` +
        `{"decision":"allow"} or {"decision":"block","reason":"…"}.\n\n` +
        `Payload:\n${JSON.stringify(payload).slice(0, 40_000)}`;
      let out = "";
      for await (const ev of provider.stream({
        model,
        messages: [{ role: "user", content: [{ type: "text", text: body }] }],
        maxTokens: 1024,
        auxiliary: true,
      })) {
        if (ev.kind === "text_delta") out += ev.text;
        if (ev.kind === "error") throw new Error(ev.message);
      }
      return out.trim();
    },
    agent: async (objective, payload) => {
      if (!subagentRunner) {
        return JSON.stringify({
          decision: "allow",
          reason: "agent hook: no sub-agent runner available",
        });
      }
      const result = await subagentRunner.run({
        objective:
          `${objective}\n\n` +
          `When finished, reply with JSON only: ` +
          `{"decision":"allow"} or {"decision":"block","reason":"…"}.\n\n` +
          `Context payload:\n${JSON.stringify(payload).slice(0, 20_000)}`,
        cwd: host.cwd,
        agentType: "explore",
        maxSteps: 20,
      });
      return result.conclusion.trim() || JSON.stringify({ decision: "allow" });
    },
    // Lazy: MCP starts after builtins; read `host.mcp` at call time.
    mcp: async (serverTool, args) => {
      const mgr = host.mcp;
      if (!mgr) throw new Error("MCP manager unavailable");
      const colon = serverTool.indexOf(":");
      const server = colon > 0 ? serverTool.slice(0, colon) : "";
      const tool = colon > 0 ? serverTool.slice(colon + 1) : serverTool;
      if (!server || !tool) throw new Error(`invalid mcp tool id: ${serverTool}`);
      const r = await mgr.invoke(server, tool, args, host.mcpRequestHandler);
      return (r.content ?? "").trim() || JSON.stringify(r);
    },
  });
}

import type { ContentBlock, ImageAttachment, MessageDelta, PlanStep, SavedUpload, ToolErrorInfo, ToolInvocationInfo, UsageInfo } from "./blocks.js";
import type { InputFitResolution } from "./chatProvider.js";
import type {
  AttemptEvent,
  CompactionActiveWork,
  CompactionDiagnosticEvent,
  CompactionDiagnosticTrigger,
  CompactionRungTrace,
  CompactionSummaryFailure,
  CompactionTranscriptLevel,
  EventMeta,
  ExecutionClaim,
  InterruptedRunInfo,
  PermissionDecisionAuditScope,
  PermissionDecisionAuditSource,
  SystemNoticeEvent,
} from "./eventParts.js";
import type { FollowUpItem } from "./followUps.js";
import type { HookEventName, HookExecutionOutcome, HookProvenance } from "./hooks.js";
import type { AgentMode, PermissionMode } from "./modes.js";
import type { PolicyProvenance, PreflightPolicyMatrixStep } from "./permissions.js";
import type { ProviderFailureKind } from "./provider.js";
import type { UsageEvent } from "./usage.js";

export type {
  AttemptEvent,
  CompactionActiveWork,
  CompactionDiagnosticEvent,
  CompactionDiagnosticImplementation,
  CompactionDiagnosticPhase,
  CompactionDiagnosticTrigger,
  CompactionRungTrace,
  CompactionSummaryFailure,
  CompactionTranscriptLevel,
  EventMeta,
  ExecutionClaim,
  InterruptedRunInfo,
  InterruptedSealedInvocation,
  InterruptedSealedTool,
  PermissionDecisionAuditScope,
  PermissionDecisionAuditSource,
  SystemNoticeEvent,
} from "./eventParts.js";

type EventBody =
  | {
      type: "message";
      id: string;
      role: "user" | "assistant";
      content: ContentBlock[];
      /**
       * Anchor this message against compaction: a pinned message is never folded,
       * trimmed, or dropped while unpinned content could be shed. Used for a key
       * requirement kept verbatim; only biases compaction eviction order.
       */
      pinned?: boolean | undefined;
      /** Images the user attached to this message. Persisted with the event so
       * later turns and resumed sessions still send them to the model. */
      images?: ImageAttachment[] | undefined;
      /** Non-image files the user uploaded; written under
       * `~/.codepilot/projects/<hash>/uploads/` and referenced in the prompt so
       * the model can read them on disk. */
      files?: SavedUpload[] | undefined;
      model?: string | undefined;
      /** Provider adapter identity that served this assistant turn (e.g.
       * "anthropic", "openai"). Together with model/endpoint it scopes
       * reasoning replay: signed/encrypted reasoning is only replayed when
       * the serving provider provenance matches. */
      provider?: string | undefined;
      /** Provider endpoint/baseURL provenance for this assistant turn, when
       * the adapter exposes one. */
      endpoint?: string | undefined;
      /** Set on the user message that opens a prompt (not on notices, steers or
       * task boundaries); the targets `/rewind` offers. */
      turnStart?: boolean | undefined;
      /** Mid-run inject drained from the steering queue. Still a real user
       * message for the model/transcript, but UIs should render it as an inline
       * inject chip — not a new right-aligned chat bubble / Q&A break. */
      steer?: boolean | undefined;
      /** What the user actually typed when it differs from the model-facing text
       * (slash-command expansions, e.g. `/browser <task>` pinning browser control).
       * The model always sees `content`; UIs render this instead when present. */
      displayAs?: string | undefined;
      /** Durable-inbox follow-up id whose consumption produced this user event.
       * Lets crash recovery distinguish "claimed but never entered the transcript"
       * (requeue) from "safely consumed" (drop the inbox claim). */
      inboxItemId?: string | undefined;
    }
  /** Rewind marker. Tree-aware sessions append it at the visible parent of the
   * target prompt, leaving the rewound span on its original branch; legacy linear
   * logs instead hide the span from the target through this event at projection
   * time. `undoTrail` carries the undo boundary sequence from the abandoned span
   * so undo/redo state survives branch selection and reloads. */
  | {
      type: "rewind";
      toMessageId: string;
      files?: boolean | undefined;
      undoTrail?:
        | Array<{
            action: "push" | "undo" | "redo";
            baselineId: string;
            afterId: string;
            label: string;
            baseTree?: string | undefined;
            afterTree?: string | undefined;
          }>
        | undefined;
    }
  /**
   * Projection-time edit of an earlier event: `target` names a message id or
   * toolCallId. `replacement` substitutes the rendered text; `null` hides the
   * event from the model view. Append-only — the original event stays in the
   * log, edits apply only when building model-facing messages (never the UI
   * transcript or persistence). Because this rewrites mid-history content it
   * busts the cached prompt prefix, same as rewind/prune — user-initiated.
   */
  | {
      type: "context_edit";
      target: string;
      replacement: string | null;
      reason?: string | undefined;
    }
  | {
      type: "message_delta";
      messageId: string;
      delta: MessageDelta;
    }
  | {
      type: "tool_call";
      id: string;
      name: string;
      input: unknown;
      invocation?: ToolInvocationInfo | undefined;
    }
  /**
   * Lifecycle marker persisted when a tool call clears permission and is about
   * to execute. Lets crash-recovery seal an orphaned call: no marker = never
   * began; marker but no result = UNKNOWN. Control event; never sent to model.
   */
  | {
      type: "tool_started";
      toolCallId: string;
      name: string;
      invocation?: ToolInvocationInfo | undefined;
    }
  /** Hook execution audit. Handler identity is a trust-subject hash, not the
   * raw command/URL, so session JSONL does not duplicate embedded secrets. */
  | {
      type: "hook_execution";
      hookEvent: HookEventName;
      handlerType: "command" | "http" | "mcp_tool" | "prompt" | "agent" | "unknown";
      outcome: HookExecutionOutcome;
      durationMs: number;
      exitCode?: number | null | undefined;
      subjectHash?: string | undefined;
      provenance?: HookProvenance | undefined;
      tool?: string | undefined;
    }
  /**
   * Audit record of an extension-point admission decision: schema validation,
   * trust outcome, failure containment, registration, or lifecycle transition
   * for plugin/MCP contributions. Written at session construction and reload
   * so the transcript alone answers why a capability is active or absent —
   * the same decisions otherwise exist only as ephemeral stderr lines.
   * Detail is capped and carries no secret material (plugin names/paths and
   * error summaries only).
   */
  | {
      type: "extension_audit";
      extension: "plugin" | "mcp";
      kind: "schema_validation" | "trust_decision" | "capability_denied" | "registration" | "failure_containment" | "lifecycle";
      /** Plugin name or MCP server name the decision concerns. */
      subject: string;
      outcome: "ok" | "rejected" | "denied" | "error" | "degraded" | "contained";
      detail?: string | undefined;
    }
  /**
   * Security audit record of a hook REWRITING data: a PreToolUse hook changing
   * the tool input, or a PostToolUse hook replacing the result. Emitted in
   * addition to the per-hook `hook_execution` row because the rewrite is the
   * security-relevant fact: without it, a hook can silently escalate a benign
   * model proposal into a destructive execution and the transcript shows only
   * the innocent original. Input-bearing BY PURPOSE (unlike correlation
   * metadata, which stays input-free) — before/after are capped previews;
   * `truncated` marks when the full text exceeded the cap.
   */
  | {
      type: "hook_rewrite";
      hookEvent: HookEventName;
      tool?: string | undefined;
      /** Which hook performed the rewrite (label + provenance when known). */
      hook: string;
      provenance?: HookProvenance | undefined;
      target: "input" | "result";
      before: string;
      after: string;
      truncated?: boolean | undefined;
    }
  /** Durable permission adjudication for one tool call. `decision` is the
   * effective allow/deny after prompts, classifiers, modes and rules; `scope`
   * records whether an allow was once/session/project/rule-backed. Control
   * event; never sent to the model and never carries raw tool input. */
  | {
      type: "permission_decision";
      invocationId: string;
      /** Interactive prompt id when this decision resolved a user-facing request.
       * Lets clients and prompt routers retire the exact card even when the
       * waiter was unlocked by another Always grant rather than answered. */
      requestId?: string | undefined;
      /** Model-visible call id when adjudicating a direct call. */
      toolCallId?: string | undefined;
      /** Outer call when this decision belongs to a nested invocation. */
      parentToolCallId?: string | undefined;
      tool: string;
      decision: "allow" | "deny";
      source: PermissionDecisionAuditSource;
      scope: PermissionDecisionAuditScope;
      reason?: string | undefined;
      cause?: PolicyProvenance | undefined;
      /** Generic preflight matrix stage reached before settlement/composition.
       * Kept beside `cause` so audit consumers can distinguish the base-matrix
       * diagnosis from the final deciding input (for example a session fallback
       * grant or a restrictive tool-semantic refinement). */
      matrixStep?: PreflightPolicyMatrixStep | undefined;
      policyVersion: number;
      inputHash?: string | undefined;
      /** The exact rules a session/project-scoped grant recorded — present only
       * when the decision created them. The persisted config is mutable (rules
       * can be edited out later), so without this the chain alone cannot
       * reconstruct what an "always" grant actually vouched for. Not raw tool
       * input: the rules are the policy artifact itself, stored in plaintext
       * config by the same act. */
      grantedRules?: string[] | undefined;
      /** Coverage record of the auto-permission reviewer episode behind this
       * decision, present whenever the classifier ran for this call — even
       * when the verdict was uncertain and a human or mode made the final
       * decision. Without it the audit chain cannot measure the reviewer's
       * verdict distribution, confidence calibration, or evidence cost. */
      classifier?:
        | {
            verdict: "allow" | "deny" | "uncertain";
            confidence?: number | undefined;
            /** The verdict the model returned before the confidence floor demoted
             * it — audit honesty about "could not decide" vs "guessed". */
            demotedFrom?: "allow" | "deny" | undefined;
            /** The evidence line the reviewer said decided its verdict. Untrusted
             * transcript-derived content, bounded by the classifier. */
            evidenceCited?: string | undefined;
            /** Estimated tokens of transcript evidence the verdict was based on. */
            evidenceTokens?: number | undefined;
          }
        | undefined;
    }
  /**
   * Nested tool invocation lifecycle (code_mode helpers / tools.call). Control
   * event for audit and crash diagnosis; never sent to the model. A finished
   * event without a matching started event means execution never began
   * (permission/hook/validation rejection, pre-execution supersede/cancel,
   * or an idempotent replay).
   */
  | {
      type: "tool_invocation";
      invocationId: string;
      parentToolCallId?: string | undefined;
      /** Sub-agent session scope for a terminal row persisted in the parent
       * session during crash recovery. Normal relayed rows inherit this scope
       * from their subagent wrapper instead; the explicit field lets recovery
       * merge an input-free seal without duplicating the wrapper objective. */
      subagentSessionId?: string | undefined;
      /** Session containing the task invocation that spawned the sub-agent scope. */
      subagentParentSessionId?: string | undefined;
      /** Task invocation in the parent session that spawned the sub-agent scope. */
      subagentParentToolCallId?: string | undefined;
      name: string;
      phase: "started" | "finished";
      invocation?: ToolInvocationInfo | undefined;
      ok?: boolean | undefined;
      error?: ToolErrorInfo | undefined;
      durationMs?: number | undefined;
    }
  /**
   * Loop-detection telemetry emitted when a layer fires (warn/refuse/seq/path/
   * ask_reask). `count` is the exact-repetition count at fire time. Control
   * event; never sent to the model.
   */
  | {
      type: "doom_loop";
      kind: "warn" | "refuse" | "seq" | "path" | "ask_reask";
      tool: string;
      count: number;
    }
  | {
      type: "tool_result";
      toolCallId: string;
      name: string;
      content: string;
      isError?: boolean | undefined;
      error?: ToolErrorInfo | undefined;
      /** Structured payload for programmatic consumers (MCP structuredContent,
       * validated write-tool summaries). Never serialized into the model
       * transcript. Additive on the wire: older readers ignore it. */
      structuredContent?: unknown | undefined;
      artifactRef?: string | undefined;
      invocation?: ToolInvocationInfo | undefined;
      /** Images returned by image-capable tools (e.g. read_image). They are
       * emitted alongside the tool_result as image content blocks so the
       * model can see them. */
      images?: ImageAttachment[] | undefined;
      audio?: import("./blocks.js").AudioAttachment[] | undefined;
    }
  | { type: "plan"; steps: PlanStep[] }
  | UsageEvent
  | {
      /**
       * Timing record for a single LLM request (one provider stream within a
       * turn). Persisted to the session log so slow turns can be diagnosed
       * precisely instead of inferred from file mtimes.
       */
      type: "request";
      /** Epoch ms when the provider stream was initiated. */
      startedAt: number;
      /** Epoch ms when the stream finished (or errored/aborted). */
      finishedAt: number;
      /** Wall-clock duration in ms (finishedAt − startedAt). */
      durationMs: number;
      /** Time-to-first-token in ms, when observed (first delta/usage). */
      ttftMs?: number | undefined;
      /** Model that served the request. After a pre-content failover this is the
       * backup provider's default model, not the originally requested model. */
      model?: string | undefined;
      /** Provider that served the request, when a failover selected a backup. */
      provider?: string | undefined;
      /** Prompt tokens sent (input), when the provider reported usage. */
      inputTokens?: number | undefined;
      /** Completion tokens produced (output), when reported. */
      outputTokens?: number | undefined;
      /** Prompt tokens served from cache, when reported. Kept separate from
       * inputTokens because providers differ on whether cached tokens are also
       * included in input; this field is for cost/latency analysis, not billing math. */
      cacheReadTokens?: number | undefined;
      /** Prompt tokens written into cache, when reported. */
      cacheWriteTokens?: number | undefined;
      /** Explicit prompt-cache breakpoints placed by the request (Anthropic). */
      cacheBreakpoints?: number | undefined;
      /** False when the request errored or was aborted mid-stream. */
      ok: boolean;
      /** Durable system notices included in this request's runtime_context. A
       * successful request is the delivery receipt for these ids; failed requests
       * do not clear the pending notices. */
      systemNoticeIds?: string[] | undefined;
      /** Provider-reported failure classification for a failed request, when known. */
      failureKind?: ProviderFailureKind | undefined;
      /** sha256 fingerprint (truncated) of the normalized wire request — same
       * canonicalization as the golden-replay oracle, so a replayed session can be
       * verified against what production actually sent. */
      inputFingerprint?: string | undefined;
      /** OTLP/W3C trace and client span ids for this provider request. */
      traceId?: string | undefined;
      spanId?: string | undefined;
    }
  | {
      /** Durable manifest of the semantic input channels of one provider request.
       * The full transcript stays authoritative; this row stores component hashes
       * and artifact refs for the parts that are not independently reconstructible
       * from transcript events (system layers, tool schemas, generated suffixes,
       * plugin-transformed/provider-only messages, provider-native opaque windows).
       * Control event; never sent to the model. */
      type: "request_input";
      /** Same normalized full-request fingerprint carried by the timing row. */
      inputFingerprint: string;
      /** Hash of the exact final message array passed to the provider adapter. */
      wireMessagesHash: string;
      /** Hash of the message array before generated runtime/trailing suffixes. */
      baseMessagesHash: string;
      systemPromptHash?: string | undefined;
      toolsHash?: string | undefined;
      controlsHash: string;
      nativePrefixHash?: string | undefined;
      systemPromptArtifactRef?: string | undefined;
      toolsArtifactRef?: string | undefined;
      controlsArtifactRef?: string | undefined;
      /** Exact base messages when a plugin transform rewrote them or a
       * provider-only resume nudge made them diverge from the transcript. */
      messagesArtifactRef?: string | undefined;
      /** Exact generated suffix messages appended by the harness. */
      generatedSuffixArtifactRef?: string | undefined;
      nativePrefixArtifactRef?: string | undefined;
      /** Secret-free provider adapter/prepared-call construction snapshot. */
      providerConfigArtifactRef?: string | undefined;
      /** Exact static/stable/volatile prompt-channel attribution. */
      promptCompositionArtifactRef?: string | undefined;
      contextTransform: "absent" | "unchanged" | "rewritten";
      /** Projection used for transcript-derived messages. Non-live projections
       * require an exact messages artifact because fork-header semantics are
       * not encoded in ordinary event rows. */
      transcriptProjection?: "live" | "full-history-fork-raw" | undefined;
      runtimeContext: "absent" | "generated";
      trailingUser: "absent" | "generated";
      nativePrefixState: "absent" | "adopted-opaque";
      providerOnlyTrailingCount: number;
      messageCount: number;
      toolCount: number;
      systemPromptBlockCount: number;
      /** Provider-specific generation-budget resolution when the adapter has
       * deterministic budget semantics. Records both inputs and effective
       * outputs so replay can explain the wire values without re-deriving
       * adapter-private constants. */
      /** Input-side output-ceiling fit evaluated for this request. Present
       * when context-window metadata made the fit decidable. */
      inputFit?: InputFitResolution | undefined;
      outputBudget?:
        | {
            provider: "anthropic" | "gemini";
            requestedMaxTokens?: number | undefined;
            hardMaxOutputTokens?: number | undefined;
            requestedThinkingBudget: number;
            effectiveMaxTokens?: number | undefined;
            effectiveThinkingBudget: number;
            thinkingEnabled: boolean;
            answerHeadroom: number;
            maxTokensClampedToHardCap: boolean;
            thinkingBudgetClamped: boolean;
            thinkingDisabledForAnswerRoom: boolean;
            reasons: string[];
          }
        | undefined;
    }
  | {
      /** User-defined bookmark on a tree node, resolving by target in append-only
       * order (last write wins; absent `label` clears). Never part of the model
       * view — labels exist so tree navigation can show meaningful landmarks. */
      type: "label";
      targetNodeId: string;
      label?: string | undefined;
    }
  | {
      /** Branch navigation fact. The event is stamped with `treeParent` equal to
       * `toNodeId`, so appending it atomically starts the active branch there while
       * the abandoned branch remains in the log. */
      type: "branch";
      fromNodeId?: string | undefined;
      toNodeId: string;
    }
  | {
      /** Summary of an abandoned tree branch, persisted at the destination node
       * when navigation moves the leaf. The span from the previous leaf back to
       * the common ancestor is compressed by the small model so the destination
       * context keeps what was explored instead of losing it. Append-only like
       * every event; participates in the model view as a user-role context block. */
      type: "branch_summary";
      summary: string;
      /** Node id of the leaf that was abandoned (start of the summarized span). */
      fromNodeId: string;
      /** Files the abandoned branch read / modified — cumulative across nested
       * summaries so repeated exploration keeps one ledger. */
      readFiles?: string[] | undefined;
      modifiedFiles?: string[] | undefined;
    }
  | {
      type: "compaction";
      summary: string;
      /**
       * Context reduction kind: `"summary"` (default) drops old history behind an
       * LLM summary (original turns stay on disk); `"micro-fold"` keeps history
       * but overlays short stubs onto old large tool_results via `folds`.
       */
      kind?: "summary" | "micro-fold" | undefined;
      /**
       * Iterative-compaction generation: 1 = written from a full summarisation pass,
       * N>1 = produced by updating the generation N-1 checkpoint with only the new
       * interval. Absent on pre-incremental archives reads as generation 1. The
       * rewrite guardrail forces a fresh full pass at the cap so summary drift
       * cannot compound unboundedly.
       */
      generation?: number | undefined;
      /**
       * Index into the append-only session file of the first event still in
       * the live context after this summary. Used to rebuild the model view
       * on resume without re-summarising.
       */
      keepFrom?: number | undefined;
      /** Severest degradation tier this compaction reached (`transcriptLevels`
       * vocabulary). Persisted so replay and diagnostics read the degradation
       * from the log itself instead of re-deriving it from side effects. */
      level?: CompactionTranscriptLevel | undefined;
      /** Tail/body stubs: each replaces the matching tool_result body in the
       * model view; the full text stays earlier in the JSONL. Summary
       * boundaries record folds for their retained tail; `"micro-fold"`
       * events carry standalone overlays. */
      folds?:
        | Array<{
            toolCallId: string;
            content: string;
            originalChars: number;
            name?: string | undefined;
          }>
        | undefined;
      /** Assistant message ids whose reasoning blocks are omitted from the
       * model-facing tail (the active tool-loop turn keeps its latest reasoning). */
      stripReasoningMessageIds?: string[] | undefined;
      /** Per-rung decision trace of the compaction run that produced this
       * boundary: which mechanism fired, why, and tokens before/after each.
       * Absent on logs written before rung tracing existed. */
      rungs?: CompactionRungTrace[] | undefined;
      /** Summary failure classification when this boundary was produced by the
       * hard-trim fallback. Present on the boundary itself so clients do not have
       * to correlate a separate diagnostic row. */
      summaryFailure?: CompactionSummaryFailure | undefined;
      /** Side-effect owners still running at this checkpoint. Replayed into the
       * model view so compaction cannot make the agent forget work it must poll,
       * wait for, or interrupt rather than restart. */
      activeWork?: CompactionActiveWork | undefined;
    }
  | {
      /** Durable provider-native compaction window state. Append-only: the
       * latest adopt/clear row decides the opaque prefix replayed on resume,
       * scoped by identityHash to the producer model/provider/endpoint. Never
       * sent to the model as transcript content. */
      type: "native_compaction";
      action: "adopt" | "clear";
      /** Opaque provider input items replacing the covered base messages. */
      items?: unknown[] | undefined;
      /** Number of leading base provider messages replaced by `items`. */
      coversMessages?: number | undefined;
      /** SHA-256 of the producer identity the opaque window is valid for. */
      identityHash: string;
      model?: string | undefined;
      provider?: string | undefined;
    }
  | {
      /** Zero-cost final overflow fallback: this boundary starts a fresh model
       * context window without calling a summariser and without rewriting any
       * prior event. The append-only log before it remains authoritative history;
       * the live model view begins at this boundary. */
      type: "token_budget_reset";
      trigger: CompactionDiagnosticTrigger;
      reason: string;
      /** Short provider-visible orientation notice; contains no copied old
       * transcript content. */
      message: string;
      tokensBefore: number;
      tokensAfter: number;
      /** Reset is the severest degradation tier because no handoff survives. */
      level: "hard-trim";
      rungs: CompactionRungTrace[];
    }
  | CompactionDiagnosticEvent
  /**
   * A large payload was moved to the artifact store, leaving a head+tail stub in
   * the owning event. Durable record so a fork can replicate, artifact GC can
   * walk refs, and audit can account for offloads. NOT sent to the model.
   */
  | {
      type: "content_replacement";
      /** The event whose content was offloaded: the owning tool_call id for a
       * tool_result / tool_call_input, or the message id for an offloaded image. */
      ownerId: string;
      /** What kind of payload was replaced. */
      target: "tool_result" | "image" | "tool_call_input";
      /** The content-addressed artifact ref the full payload now lives at. */
      artifactRef: string;
      /** Size of the replaced payload in bytes (pre-offload). */
      bytes: number;
      /** Originating tool name, when the payload came from a tool call/result. */
      tool?: string | undefined;
    }
  | {
      type: "status";
      status: "idle" | "running" | "waiting_permission" | "compacting";
      /**
       * Durable-execution claim, attached to the opening `running` status of a
       * real turn (and optional progress updates with `phase` / `lastSeq`).
       * Its presence in the JSONL tail after an unclean shutdown is the
       * crash-recovery signal; cleared by the trailing `idle`.
       */
      claim?: ExecutionClaim | undefined;
    }
  /**
   * Structured file ledger for compaction: which paths were read vs modified
   * in a dropped window. Merged across rounds; never sent to the model as a
   * standalone event (folded into handoff text / volatile notes).
   */
  | {
      type: "file_ledger";
      read: string[];
      modified: string[];
    }
  | {
      type: "error";
      message: string;
      recoverable: boolean;
      /** Server-computed next step, attached at emission so every client —
       * including ones outside the TypeScript rendering kit — can show the
       * same verbatim guidance. Absent when the message already embeds its
       * own next step; legacy events predate the field and classify at
       * render time instead. */
      recoveryHint?: string | undefined;
    }
  | AttemptEvent
  /** Live output chunk of a running user shell command. Ephemeral by design —
   * notify-only like `message_delta`: never persisted, never in the model-facing
   * transcript. `id` correlates with the durable `user_bash` event that replaces
   * the live row on completion. */
  | { type: "user_bash_output"; id: string; command: string; delta: string }
  /** A prior run was interrupted (crash/kill) and sealed to idle by the
   * crash-recovery sweep. Advisory for the host; NOT persisted and never sent
   * to the model (it gets recovery context via the `<interrupted_run>` block). */
  | ({ type: "interrupted_run" } & InterruptedRunInfo)
  /** Provider failure being recovered. Not persisted. When `discardMessageId`
   * is set, the partially streamed assistant message with that id was
   * thrown away and will be regenerated, together with the tool calls in
   * `discardToolCallIds`. That only happens while NO tool of the attempt has
   * started (retryGate), so the list only ever holds never-started calls. Once
   * a tool has started the message is sealed instead: the notice carries no
   * `discardMessageId`, and the started calls keep their real `tool_result`. */
  | {
      type: "retry";
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      reason: string;
      discardMessageId?: string | undefined;
      discardToolCallIds?: string[] | undefined;
    }
  /** The fallback chain switched to a backup provider before any content was
   * produced. Carries the from/to provider names, the triggering error, and the
   * structured failover class (rate_limit / overloaded / server_5xx / transport
   * / quota). Observational only: never sent to the model, zero context cost. */
  | {
      type: "provider_failover";
      from: string;
      to: string;
      reason: string;
      failureKind: string;
      /** Default model of the provider that took over the request. */
      model?: string | undefined;
      requestedModel?: string | undefined;
      actualModel?: string | undefined;
    }
  /** Capability enforcement rewrote/clamped part of an outbound request (e.g.
   * image blocks replaced on a text-only model, maxTokens clamped). Surfaced so
   * hosts can distinguish "user sent no image" from "image dropped". Observational
   * only: never sent to the model, zero context cost. */
  | {
      type: "provider_capability_degraded";
      capability: string;
      detail: string;
      model?: string | undefined;
    }
  /** Live progress marker — what the run is waiting on right now (the model,
   * or the named tools). Not persisted. */
  | {
      type: "activity";
      phase: "model" | "tools";
      since: number;
      tools?: string[] | undefined;
    }
  /** Attribution for one step-policy verdict. Host/debug-only; not persisted. */
  | {
      type: "policy_verdict";
      turn: number;
      policy: string;
      verdict: "notice" | "lockTools" | "wrapUp";
    }
  /** Per-turn budget snapshot for the client status line. Emitted each turn so
   * a UI can show progress/stall. `windDownAt`/`maxTurns` null when unlimited;
   * `warning` true at/after the "turns left" nudge. Not persisted; not sent to
   * the model. */
  | {
      type: "turn_budget";
      turn: number;
      windDownAt: number | null;
      maxTurns: number | null;
      stalledTurns: number;
      warning?: boolean | undefined;
    }
  /** Stop hook blocked ending the turn; the agent will continue. Not persisted. */
  | { type: "stop_continue"; count: number; cap: number; reason: string }
  /** Session cost/token budget exhausted: the run ended at a turn boundary
   * with this audit frame rather than truncating silently. Persisted — it is
   * the durable evidence of why the session stopped spending. */
  | {
      type: "budget_exceeded";
      which: "cost" | "tokens";
      limit: number;
      observed: number;
      usage: { input: number; output: number; costUSD?: number | undefined };
    }
  /** Live progress of one sub-agent spawned by a `task` call, for UIs. Never
   * sent to the model. `sessionId` is the sub-agent's run id (pass back as
   * `continue_session_id` to continue it); `runSeq` is a session-global monotonic
   * counter for unique UI labels. */
  | {
      type: "subagent";
      parentToolCallId: string;
      index: number;
      objective: string;
      state?: "running" | "ok" | "failed" | "interrupted" | undefined;
      event?: Event | undefined;
      sessionId?: string | undefined;
      runSeq?: number | undefined;
      /** True for a sub-agent dispatched with `run: "background"` (returns
       * immediately; delivers a one-time completion summary to the parent). */
      background?: boolean | undefined;
      /** Terminal conclusion metadata for job centers/replay; not model input. */
      summary?: string | undefined;
      steps?: number | undefined;
      /** Terminal token/cost usage for this child run, including its own
       * nested delegations. Present only on terminal state rows. */
      usage?: UsageInfo | undefined;
      agentType?: string | undefined;
      model?: string | undefined;
      teamRole?: string | undefined;
      teamMember?: string | undefined;
    }
  | { type: "mode"; mode: AgentMode }
  /** Live permission-mode switch, persisted so crash recovery can reconstruct
   * the session's effective approval posture at interruption time — without it
   * a tightening switch (yolo → ask) would be invisible to unattended-resume
   * gating, silently resuming with the looser configured default. */
  | { type: "permission_mode"; mode: PermissionMode }
  | {
      type: "mode_request";
      mode: AgentMode;
      reason?: string | undefined;
      rememberAuto?: boolean | undefined;
      rememberAutoScope?: "session" | "repo" | "user" | undefined;
    }
  /** The model asked (via `goal` action=start) to escalate the current task into a
   * long-horizon goal loop. The host picks this up and drives rounds via
   * `runGoal` on this session. Nothing auto-fires in core. */
  | {
      type: "goal_request";
      /** Stable id of the goal loop this request starts. Present when the
       * host assigned an id before the event was persisted; rounds are scoped
       * to this id so a later goal never inherits an earlier goal's counter. */
      goalId?: string | undefined;
      objective: string;
      maxRounds?: number | undefined;
      reason?: string | undefined;
    }
  /** The model reported the goal's status via the structured `goal_status`
   * tool — the authoritative, format-drift-proof channel the goal loop trusts
   * ahead of scanning assistant text for `<goal_status>` markers. Only
   * meaningful inside an active goal loop; a no-op otherwise. Never sent to the
   * model. */
  | {
      type: "goal_status";
      /** Goal id this status belongs to, when known by the emitter. */
      goalId?: string | undefined;
      status: "completed" | "blocked";
      reason?: string | undefined;
    }
  /** Structured per-round progress of an active goal loop, persisted to the
   * session JSONL so replay can reconstruct the goal's state without the
   * checkpoint file. Carries the goal id and objective, the round index,
   * terminal/running status, stall accounting, and any validation/blocker
   * detail. Purely informational for the model — never sent to the provider. */
  | {
      type: "goal_progress";
      /** Persistent id of the goal this round belongs to. */
      goalId?: string | undefined;
      /** Objective the goal is driving; mirrored onto each event so replay can
       * reconstruct an unfinished goal from the JSONL alone. */
      objective?: string | undefined;
      round: number;
      status: "running" | "completed" | "blocked" | "round_limit";
      maxRounds?: number | undefined;
      maxStalls?: number | undefined;
      /** Consecutive no-progress rounds observed after this round's outcome. */
      stalls?: number | undefined;
      /** Whether the round made observable progress (write, successful shell,
       * or plan step advanced), when the loop judged it. */
      progress?: boolean | undefined;
      reason?: string | undefined;
      blockedReason?: string | undefined;
    }
  /** A single edit applied by `edit_file`, streamed live for UIs so a
   * multi-edit (or large-file) edit shows progress as each hunk lands rather
   * than only at the final tool_result. `index`/`total` track position within a
   * multi-edit batch. Informational only — never sent to the model (the
   * tool_result already carries the authoritative outcome). */
  | {
      type: "edit_delta";
      path: string;
      index: number;
      total: number;
      strategy: string;
      occurrences: number;
    }
  /** Live output preview from a running foreground `bash` call, streamed so
   * long builds/tests show progress instead of a silent spinner. `tail` is the
   * bounded tail of merged stdout/stderr in arrival order and replaces the
   * prior preview wholesale; `truncated` means output volume exceeded the
   * preview budget (the tail shows the END of output). Throttled (~100ms) and
   * informational only — never sent to the model, never persisted as
   * transcript: the tool_result remains the authoritative outcome and
   * supersedes the preview when it lands. A final flush fires as the command
   * finishes so output inside the last throttle window is not lost. Background jobs
   * are excluded by design — they are polled via `bash_output`. */
  | {
      type: "bash_output";
      toolCallId: string;
      tail: string;
      truncated: boolean;
    }
  /** A shell command the user ran directly from the prompt (`!`/`!!` prefix).
   * Passive context: the execution never starts a turn by itself. With
   * `excludeFromContext` unset the command and its output reach the model as a
   * user-role note on later turns; with it set the entry is transcript-only —
   * never sent and never counted toward context pressure. */
  | {
      type: "user_bash";
      /** Execution correlation id — matches the ephemeral `user_bash_output`
       * chunks streamed while the command ran. Absent on entries written before
       * streaming existed. */
      id?: string | undefined;
      command: string;
      output: string;
      exitCode: number | null;
      cancelled: boolean;
      truncated: boolean;
      excludeFromContext?: boolean | undefined;
    }
  /** A browser action the user invoked directly (`/browser …`) — explicit user
   * control of the session browser with no model judgment in the loop. Passive
   * context like `user_bash`: never starts a turn; the output joins the model
   * view so later prompts can reason over what the user captured. */
  | {
      type: "browser_direct";
      id?: string | undefined;
      /** The verb line as typed after `/browser` — e.g. `click e5`. */
      command: string;
      /** Rendered result text — the snapshot, the tab list, or the failure. */
      output: string;
      ok: boolean;
    }
  /** Session endpoint changed via setModel / setProvider. */
  | { type: "model"; model: string; providerId?: string | undefined }
  | TeamMessageEvent
  /** Follow-up prompts queued while a run is busy. Not sent to the model;
   * UI-only. The queue itself lives on the Session; this event mirrors it. */
  | {
      type: "followup";
      action: "queued" | "removed" | "cleared" | "started" | "updated";
      items: FollowUpItem[];
    }
  /**
   * Anchor/unanchor a prior message against compaction (`pinned` on its
   * `message` event). Append-only safe: the original line is never rewritten;
   * on load the latest `pin` for a message id wins (last-writer-wins).
   */
  | { type: "pin"; messageId: string; pinned: boolean }
  /** Durable snapshot of the monotonic advertised-tool union, persisted when the
   * union grows. Control event — never sent to the provider. On reload it reseeds
   * the in-memory union so the wire surface cannot silently shrink across a
   * restart (which would bust provider prompt caches invisibly), and replay /
   * cache attribution read the same fact instead of reconstructing it. */
  | { type: "tool_surface"; names: string[] }
  /** Deferred tools explicitly activated for direct-wire exposure. Control
   * event — never sent to the provider. Activation (for example a PTY bash
   * call promoting write_stdin) takes effect on the next wire construction;
   * persisting the decision itself keeps reloads and forks faithful even when
   * no later provider turn has happened yet. Discovery search does not
   * activate tools because changing the provider tool list mid-session busts
   * the prompt-cache prefix. */
  | { type: "tool_activation"; names: string[] }
  /** Plugin-UI frame lifecycle. TRANSIENT — live UI channel only, never
   * persisted to the JSONL transcript and never sent to the provider: panel
   * content is a rendering fact, not a session fact, and a reload re-derives
   * it from the plugin rather than replaying pixels. The frame payload is
   * opaque JSON at this transport layer; the authoritative schema gate is the
   * plugin-UI contract validator every frame passes before emission. */
  | {
      type: "plugin_ui";
      plugin: string;
      panelId: string;
      op: "render" | "update" | "unrender";
      /** Full replacement frame for render/update; absent for unrender. */
      frame?: Record<string, unknown> | undefined;
    }
  /** A turn-boundary snapshot pair pushed onto (or moved between) the undo/redo
   * stacks, so `/undo` survives a reload. `action` replays the stack mutation on
   * load: `"push"` appends an undo entry (and clears redo), `"undo"` moves the
   * top undo entry to redo, `"redo"` moves it back. A control event — never sent
   * to the provider and absent from the live transcript's model view. */
  | {
      type: "undo_boundary";
      action: "push" | "undo" | "redo";
      baselineId: string;
      afterId: string;
      label: string;
      /** Shadow-git workspace trees before/after the turn (workspaceTracker.ts);
       * cover changes made by bash/MCP. Absent when the snapshot could not be taken. */
      baseTree?: string | undefined;
      afterTree?: string | undefined;
    }
  /** Paths that changed between the turn's before/after workspace snapshots.
   * Recorded so the changed-files list includes edits made by shell commands
   * and scripts, including in folders that are not a git repository. Control
   * event; never sent to the model. */
  | {
      type: "workspace_files";
      files: Array<{
        path: string;
        status: "added" | "modified" | "deleted";
        added: number;
        removed: number;
      }>;
    }
  /** Durable engine-generated notice awaiting delivery through runtime_context.
   * Control event; never sent to the model as a transcript message. The notice
   * text is stored once here so a restart cannot silently drop background
   * completion evidence, and `request.systemNoticeIds` is the delivery receipt. */
  | SystemNoticeEvent
  /** Telemetry: the streaming-degeneration guard stopped a turn whose output
   * collapsed into a short repeating unit. `unit`/`repeats`/`soFarLen` describe
   * the loop. Informational; never sent to the model. */
  | {
      type: "degeneration";
      action: "stopped";
      unit: string;
      repeats: number;
      soFarLen: number;
    }
  /** Egress-proxy control evidence. `refusal`: a host outside the allowlist
   * was refused (deduplicated per host per session). `tunnel`: a CONNECT to a
   * credential-brokered host was TLS-terminated — the per-host audit that
   * injection rules are actually exercising their authority. `secret_failure`:
   * a configured secret source produced no value, meaning brokered traffic is
   * going out WITHOUT the credential the operator configured; `attempts`/
   * `failures` are the running resolver counters so failure rate is derivable
   * from the log itself. Carries host/port/header/source/counters only —
   * never secret values, never command strings, never request content.
   * Control event; never sent to the model. */
  | {
      type: "net_proxy";
      kind: "refusal" | "tunnel" | "secret_failure";
      host: string;
      port?: number | undefined;
      header?: string | undefined;
      source?: "env" | "command" | undefined;
      attempts?: number | undefined;
      failures?: number | undefined;
    }
  /** Explicit hole left by unreadable JSONL lines. Readers keep every intact
   * event on both sides and insert this marker so the gap is visible. */
  | {
      type: "log_gap";
      corruptLines: number;
    }
  /** Rendered volatile prompt section written only when its hash changes.
   * Control event: the live request still carries the current tail, while
   * resume and fork reconstruct the same tail from these records. */
  | {
      type: "context_injection";
      channel: string;
      hash: string;
      text: string;
    };

export type Event = EventBody & EventMeta;

export type { ClaimedFollowUpItem, FollowUpItem } from "./followUps.js";
export type { UsageAttribution, UsageAuxiliaryPurpose, UsageEvent } from "./usage.js";
export { auxiliaryUsageEvent, mergeUsageInfo } from "./usage.js";

/**
 * Communication between members of an agent team (assignments, conclusions,
 * conflict notices). Persisted/streamed to the UI for audit, but invisible to
 * the model; the parent learns the outcome from the `task` tool result.
 */
export interface TeamMessageEvent {
  type: "team_message";
  /** Member name, or "team" for orchestrator notices. */
  from: string;
  /** Target member name, or "all" for a broadcast. */
  to: string;
  content: string;
  /** Epoch milliseconds. */
  timestamp: number;
  /** What kind of message this is, for UI grouping. */
  kind?: "assignment" | "conclusion" | "conflict" | "summary" | "status" | undefined;
  /** Durable session id of the member this message is about, when applicable. */
  sessionId?: string | undefined;
}

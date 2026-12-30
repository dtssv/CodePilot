import type { MemoryContents } from "@codepilot/memory/memory.js";
import type { Skill } from "@codepilot/skills/skills.js";
import type { PlanStep } from "@codepilot/contracts/blocks.js";
import type { AgentMode, PermissionMode } from "@codepilot/contracts/modes.js";
import type { EnvironmentProvider } from "@codepilot/platform/env.js";

/**
 * Output style: `concise` (default), `explanatory` (lead with the why,
 * surface trade-offs), or `learning` (also teach concepts a junior engineer
 * would need).
 */
export type OutputStyle = "concise" | "explanatory" | "learning";

/** Built-in sub-agent prompt profiles (specialist short prompts). */
export type SubagentPromptProfile = "explore" | "plan" | "worker";

export interface SystemPromptContext {
  cwd: string;
  /** Hard output-language override from config (`language`). When set, an
   * explicit directive rides the volatile tail. */
  language?: string | undefined;
  /** Session id (for citation in artifacts / logs). */
  sessionId?: string | undefined;
  /** Model-specific instructions resolved from the capability-declared
   * template reference. Injected as a model-sourced section after the core
   * policy blocks — a refinement layer, never a replacement of core policy. */
  modelInstructions?: string | undefined;
  /** Host surface: "cli" | "tui" | "vscode" | "idea". */
  hostSurface?: "cli" | "tui" | "vscode" | "idea" | undefined;
  memory: MemoryContents;
  plan?: PlanStep[] | undefined;
  toolNames: string[];
  /**
   * Parent project-bootstrap additions (CODEPILOT.md extras, user overrides)
   * → Project-Specific Notes. Do NOT put sandbox / delivery / resume here —
   * those belong in `sessionNotes` (volatile). Do NOT put sub-agent role here.
   */
  extra?: string | undefined;
  /**
   * Session-variant harness notes (sandbox posture, resume, custom agents).
   * Rides the volatile tail so granting a writable root does not bust the
   * cached system prefix. Delivery roots live in `<runtime>`, not here.
   */
  sessionNotes?: string | undefined;
  /** Host-fixed facts about the shell behind `bash` (dialect, path form).
   * Rides the cached stable tier; rendered only when `bash` is exposed. */
  shellEnvironment?: string | undefined;
  /** Pre-rendered path-scoped rules active for this turn (matched against
   * the session's touched-file set upstream). Volatile by construction: the
   * touched set grows mid-session, so this must never enter the stable
   * prefix — the harness mounts it as a declared volatile section. */
  pathScopedRules?: string | undefined;
  /** Bodies of skills whose `paths` globs matched a file touched this session.
   * Volatile: the set grows as files are read, so it rides the hashed injection log. */
  pathTriggeredSkills?: string | undefined;
  /** Query-time recalled notes for this turn. Volatile: the selected set
   * changes with the user query, so this rides the hashed injection log. */
  relevantMemories?: string | undefined;
  model?: string | undefined;
  provider?: string | undefined;
  /** Collaboration mode (default: "agent"). */
  mode?: AgentMode | undefined;
  /** Live permission tier (ask / auto-edit / yolo / …). Surfaced in `<runtime>`. */
  permissionMode?: PermissionMode | undefined;
  /** Output style (default: "concise"). */
  outputStyle?: OutputStyle | undefined;
  /** Model context window in tokens — scales the static-prefix budget
   * (min(3500, window*0.15)); absent falls back to the 3500 constant. */
  contextWindow?: number | undefined;
  /**
   * Absolute path for this session's scratch directory
   * (`~/.codepilot/projects/<hash>/scratch/<sessionId>/`).
   */
  scratchDir?: string | undefined;
  /**
   * Absolute path for this project's runtime state root
   * (`~/.codepilot/projects/<hash>/`).
   */
  projectStateDir?: string | undefined;
  /**
   * Directories where intentional project deliverables should land.
   * Defaults to `[cwd]`. Surfaced in volatile `<runtime>` so mid-session
   * grants do not rewrite the cached stableContext.
   */
  deliveryRoots?: string[] | undefined;
  /**
   * Additional sections contributed outside the core block registry (plugin
   * prompt sections). Merged into the static tier before adjudication and
   * assembly — a contributed section is a first-class section, so the
   * adjudication surface reaches it exactly like a core one.
   */
  additionalSections?:
    | Array<{
        name: string;
        order: number;
        source?: "core" | "model" | "plugin" | undefined;
        requires?: string[] | undefined;
        text: string;
      }>
    | undefined;
  /**
   * Adjudication seam for the SystemPromptSection hook chain: invoked once
   * per materialized section (after requires-filtering, before join).
   * Returning undefined leaves the section untouched; a result carries the
   * replacement text, or null to drop the section. Injection-shaped rather
   * than hook-shaped so this leaf package never depends on the hook engine.
   */
  sectionAdjudicator?: (input: {
    section: string;
    order: number;
    text: string;
    toolNames: string[];
    cwd: string;
  }) => Promise<{ text: string | null } | undefined>;
  /**
   * Override the environment provider. Tests should always supply a
   * deterministic provider.
   */
  environmentProvider?: EnvironmentProvider | undefined;
  /** Whether cwd is inside a git working tree. Set by buildSystemPrompt from
   * the environment snapshot so repository-only guidance can be omitted. */
  gitInRepo?: boolean | undefined;
  /** Skills discovered for this session (stable catalog). */
  skills?: Skill[] | undefined;
  /** MCP server instructions from initialize (volatile — may change on reconnect). */
  mcpInstructions?: Array<{ server: string; instructions: string }> | undefined;
  /**
   * When true, this prompt is for a `task` sub-agent: use a subagent profile
   * and Worker turn (not parent Collaboration Modes).
   */
  subagent?: boolean | undefined;
  /**
   * Which specialist static profile to assemble when `subagent` is true.
   * Defaults to `explore` when omitted.
   */
  subagentProfile?: SubagentPromptProfile | undefined;
  /** Custom agent body prepended before the standard sub-agent role. */
  subagentCustomBody?: string | undefined;
  /** Extra role suffix (e.g. structured-output JSON contract). */
  subagentRoleAddon?: string | undefined;
  /** The parent agent's assembled static prefix, reused verbatim as the head
   * of the sub-agent system prompt so parallel fan-out shares the provider's
   * cached prefix instead of paying a bespoke template every turn. Role and
   * custom content belong AFTER these shared bytes — divergent content at the
   * head would zero the sharing for every sibling. */
  parentStaticPrefix?: string | undefined;
}

/** Exact channel attribution for an assembled prompt layer. `reason` records
 * the mutable input that forced volatile placement; stable/static entries omit
 * it because they are required to be byte-stable across turns. */
export interface SystemPromptCompositionEntry {
  name: string;
  text: string;
  tokens?: number | undefined;
  reason?: string | undefined;
}

export interface SystemPromptComposition {
  static: SystemPromptCompositionEntry[];
  stable: SystemPromptCompositionEntry[];
  volatile: SystemPromptCompositionEntry[];
}

export interface SystemPromptResult {
  staticPrefix: string;
  /**
   * Session-stable context (lean env + git identity + memory index + skills).
   * Byte-stable across turns → rides the cached system block.
   */
  stableContext: string;
  /**
   * Volatile per-turn context (time, mode, plan, session notes). Small and
   * expected-fresh → rides `<runtime_context>` on the last user message.
   */
  volatileSuffix: string;
  /** Alias of stableContext (back-compat). */
  dynamicSuffix: string;
  full: string;
  /**
   * Per-section token attribution for `staticPrefix` (empty for sub-agent
   * short templates). Used by `/context` and budget warnings.
   */
  sections?: Array<{ name: string; text: string; tokens: number }> | undefined;
  /** Exact channel-level provenance for the three prompt tiers. This is
   * diagnostics/replay metadata; adapters still receive only the concatenated
   * tier strings. */
  composition?: SystemPromptComposition | undefined;
}

# @codepilot/toolkernel — kernel vs composition boundary

This package is the **tool execution kernel**: mechanism that is true for every
tool regardless of which capability the tool belongs to.

## Layer position (why the dependency direction looks the way it does)

The workspace DAG (`scripts/check-package-direction.mjs`) places this package
at **tier 4, above the tier-3 capability packages** (`mcp`, `providers`,
`workspace`, …). Downward edges are sanctioned: the kernel may compose
capability packages, and `package.json` carries exactly the edges the gate
whitelists. The reverse — a capability package importing the kernel — is an
upward tier violation the gate rejects. This is deliberate: tool machinery
registries, schemas, spill) is meaningless without something to operate on,
while a capability transport (an MCP stdio client) is meaningful without the
tool system.

## Kernel (lives here, by right)

| Module | Responsibility |
|--------|----------------|
| `types.ts` | The ToolDef contract: input/output schemas, permission tiers, replay posture, timeout declaration, registry types. |
| `toolTimeout.ts` | Uniform wall-clock enforcement of `ToolDef.timeoutMs` — one mechanism for every tool. |
| `toolInvocation.ts` | Canonical invocation metadata persisted on tool lifecycle events. |
| `leafExecute.ts` | Type vocabulary for nested tool execution with the full safety path. |
| `spill.ts` / `backstop.ts` | Output-size policy: oversized tool results spill to artifacts with a bounded head+tail inline view. |
| `schemaCache.ts` / `schemaCacheMemo.ts` | Session-stable wire rendering of tool schemas for prompt-cache friendliness. |
| `modes.ts` | Collaboration-mode → tool-set filtering as a pure function. |
| `narrowRegistry.ts` | Registry narrowing algebra (restrict, never widen). |
| `wirePolicy.ts` | Evaluates self-declared tool exposure (`tools[]` vs deferred discovery). |
| `jobDisplay.ts` | Display vocabulary constant for job-carrying tools. |
| `mcpSessionBind.ts` | Binding foreign MCP tools into the kernel registry contract — see below. |

## Why `mcpSessionBind` stays here (evaluated split, rejected)

`mcpSessionBind` is composition-flavored: it boots configured MCP servers,
trust-gates them, and registers their tools into a registry. Two candidate
homes were evaluated against the tier system:

- **`@codepilot/mcp` (the capability owner)** — impossible. Binding needs the
  tier-4 `ToolRegistry` type and the spill machinery; `mcp` is tier 3, so
  `mcp → toolkernel` is exactly the upward edge the direction gate exists to
  forbid. The AGENTS.md rule "session-facing binders live in the leaf package
  that owns the capability" holds where the capability is at or above the
  binder's own inputs (sandbox/permissions/trust bind against contracts and
  their own types); MCP cannot satisfy it without a tier inversion.
- **`packages/core` (the composition host)** — rejected. The binder is
  host-agnostic machinery: it depends on kernel contracts and the MCP
  capability, never on core's config loading or session orchestration (the
  project-trust `ForCwd` config composition already lives in
  `core/src/mcp/sessionBind`, the correct host-layer wrapper). Moving
  mechanism into core to satisfy a naming intuition would reverse the
  extraction direction this repository is otherwise pursuing.

The kernel→capability edge this creates (`toolkernel → @codepilot/mcp`) is the
sanctioned tier direction, whitelisted in the direction gate. What would be a
violation is capability knowledge flowing the other way: no MCP server names,
no sandbox policy shapes, no provider dialects may be hard-coded in the
capability-agnostic modules (`types`, `toolTimeout`, `spill`, `modes`, …).

## Composition (does not live here)

The **host composition layer** (`packages/core` + `packages/agentloop`) owns:
registry assembly from built-ins + plugins + MCP, project-trust `ForCwd`
config-loading wrappers, permission wiring, hook orchestration, and the
injection of executors into the agent loop. If a module needs to know *which*
tools exist in a deployment or *how sessions are configured*, it is
composition and does not belong here.

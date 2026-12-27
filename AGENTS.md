# AGENTS.md — CodePilot

Instructions for agents working in this repository. Prefer facts found in this
tree over assumptions. Keep this file short and current when rules change.

## Overview

CodePilot is a software-engineering agent: a headless engine plus thin clients
over JSON-RPC.

| Path | Role |
|------|------|
| `packages/contracts` | Dependency-free wire/domain contracts shared across the kernel |
| `packages/config` | Configuration schema, loading, merging, bundles, self-update checks |
| `packages/platform` | Workspace/project-state paths, environment detection, and git worktree primitives |
| `packages/jsonstream` | Incremental, tolerant parsing of streamed JSON (tool-input previews) |
| `packages/session-store` | Append-only JSONL session storage, branch reads, compression, derived index |
| `packages/session` | Session orchestration: state ownership, lifecycle, prompts, compaction, persistence bindings |
| `packages/trust` | Project trust decisions, permission resolution, sensitive-value redaction |
| `packages/sandbox` | OS sandbox backend, policy resolution, command wrapping |
| `packages/permissions` | Permission policy evaluation, rules, audit enrichment |
| `packages/core` | Agent loop, tools, sandbox, session orchestration, compaction, MCP |
| `packages/providers` | Provider adapters and model-capability plumbing |
| `packages/protocol` | JSON-RPC server/client, CLI serve/daemon, workspace RPCs |
| `packages/sdk` | Programmatic SDK |
| `apps/tui` | Terminal UI (also the unified `codepilot` binary entry) |
| `apps/web` | Web UI (embedded in CLI binary; also staged into Desktop) |
| `apps/desktop` | Electron desktop app |
| `apps/vscode`, `apps/idea` | IDE extensions |
| `packages/browser` | Controlled-browser primitives: backend contract, tab/ref/generation state, snapshot rendering, browser_* tool shells |
| `packages/agentloop` | Agent-loop implementation: run machinery, streaming, tool execution orchestration |
| `packages/kernel` | Agent and tool kernel primitives: runtime contract, doom loop, tool registry, spill, modes |
| `packages/context` | Compaction pipeline and context-window budget accounting |
| `packages/filechange` | File-mutation change derivation: tool inputs to reviewable diffs, session touched-files ledger |
| `packages/evals` | Evaluation harness, docker runners, CLI |
| `packages/hooks` | Hook engine, event context, adjudication chains (PermissionCheck / SystemPromptSection), fail-closed audit |
| `packages/mcp` | MCP client transports (stdio/http/sse/jsonrpc) and server management |
| `packages/memory` | Memory subsystem: store, consolidation, recall |
| `packages/plugins` | Plugin capabilities, install, gating, trust |
| `packages/skills` | Skill parsing/archive, custom agents, builtin commands |
| `packages/subagent` | Subagent orchestration, background jobs, detached owners |
| `packages/system-prompt` | Layered system-prompt assembly (blocks + profiles + build) |
| `packages/telemetry` | Audit logging chain and verification |
| `packages/tools` | Tool implementations (the tool catalog) |
| `packages/ui-kit` | Shared rendering-agnostic primitives for clients |
| `packages/workspace` | Artifact store/GC, fs observation, workspace services |

`packages/core/src` is the composition layer: `index.ts` wires the public
surface, with `agent`, `buildinfo`, `config`, `mcp`, `session`, `subagent`, and
`tools` extracted into packages (`packages/config`, `packages/session`,
`packages/kernel`, `packages/platform`, …). Shared contracts, path primitives,
environment/git primitives, session storage, trust, sandbox, permissions,
memory, hooks, workspace, telemetry, providers, compaction helpers, and
system-prompt assembly are physical leaf packages; do not move them back into
core or let them depend upward. Public API stays `index.ts` / `types.ts` at the package root of `src`.
Session-facing binders live in the leaf package that owns the capability
(`sandbox/src/sessionBind`, `permissions/src/sessionBind`, `trust/src/sessionBind`);
compaction binding is `packages/session/src/compactionBind.ts`. Do not dump new
capability wiring into more `session/session-*.ts` files.

Node `>=20`. Package manager: `corepack pnpm` (see root `packageManager`).

Typecheck and tests resolve workspace packages through the `source` export
condition, so a clean checkout typechecks without a prior build (`tsc -b`
remains available for ordered builds).

## Hard rules

1. **Evidence before claims.** Before saying this repo has or lacks a capability,
   search or read here and cite `path:line`, or mark the claim **unverified**.
   Do not infer from other products. A precise gap beats a confident wrong
   claim; if new evidence contradicts an earlier statement, say so and follow
   the evidence.
2. **Honor explicit paths.** If the user names a path, branch, or file, use that
   exact location. Do not silently redirect. If the sandbox blocks it, ask for
   permission instead of working around it.
3. **Verify before “done”.** After code changes, from the repo root run:
   - `corepack pnpm --filter @codepilot/core test`
   - tests for every other package you touched
   - `corepack pnpm -r typecheck`
   - build any packaged surface you changed
   Report real command output, not assumptions.
   **Package tests must run with the package as cwd** (or `--filter` from the
   root). Invoking `vitest run` with the repo root as cwd silently uses the
   root config: no `test/setup.ts` (HOME not redirected, trust policy env
   absent), no `resolve.conditions: ["source"]` — cross-package imports then
   hit stale `dist/` and trust resolution denies project plugins, producing
   cascading failures that are artifacts of the invocation, not the code.
   **Tests must never write to real user state** (`~/.codepilot/config.json`,
   the real sessions dir, home-root files), even when probing the sandbox
   against them: a write that succeeds destroys the very data under test, and
   a misconfigured invocation turns the suite into a data-loss incident.
   Probe read-only (existence checks, byte counts) or write canaries only to
   probe-unique filenames, and clean up in `finally`.
4. **Keep the tree clean.** Put clones, dumps, and scratch under a personal
   scratch directory — never under this repo root. Do not leave third-party
   checkouts in the project.
5. **Large exploration → `task`.** Broad multi-hop research belongs in a
   sub-agent; return a conclusion, not a raw dump, into the parent thread.

## Invariants (do not casually reverse)

- **Session source of truth is append-only JSONL** (one file per session), not a
  database. A derived, fail-soft SQLite index for list/search is allowed and
  must remain rebuildable / deletable; JSONL stays authoritative.
- **Session files are date-tiered** under `~/.codepilot/sessions/YYYY/MM/DD/`
  (derived from the ISO timestamp embedded in generated ids); pre-tiering flat
  files stay where they are and are never migrated. Never construct session
  paths by joining a sessions dir with `<id>.jsonl` or scan it with a flat
  readdir — use the resolution-aware helpers in `session-store/paths.ts`
  (`sessionPath` & co. per family file, `resolveSessionDir`,
  `scanSessionsDir`/`scanSessionsDirSync` for enumeration, both of which cover
  the flat legacy layout and the tiered one).
- **Workspace-relative path references use posix separators on every
  platform** (`toPosixPath` in `packages/platform/src/posixPath.ts`). Anything the
  model, a session log, or a client payload consumes as a relative reference
  — grep/glob hits, generated-media result paths, artifact refs — is minted
  with forward slashes: Windows file APIs accept them universally, while
  backslashes inside the shell dialects the model actually uses (git-bash,
  the WSL sandbox) are mangled as escape sequences. Absolute paths are the
  opposite: they stay platform-native because they name a real location on
  this machine, and posix-ifying them would be wrong. Tests for either class
  must build fixtures accordingly (posix for relative references,
  platform-aware `join`/`resolve` for absolute ones).
- **Native addons** (e.g. `better-sqlite3`) must stay compatible with
  `engines.node` (`>=20`). A higher native ABI can crash the process before
  fail-soft paths run.
- **OS sandbox:** seatbelt (macOS), bwrap (Linux), wsl-bwrap or win32-acl
  (Windows); win32-jobobject (lifecycle-only) is the last-resort fallback.
  - win32-acl is the native Windows backend: restricted-token write
    confinement (capability-SID ACLs + low integrity level, two independent
    barriers) through the Go jobobject helper
    (packages/sandbox/helpers/jobobject). Reads are NOT confined —
    WRITE_RESTRICTED is load-bearing because a fully restricted token cannot
    initialize a process; the capability matrix must stay honest about that.
  - Network confinement on win32-acl is provisioning-conditional. Before the
    one-time elevated `codepilot-jobobject.exe setup-elevated`, network
    policy is advisory and deny/proxy postures fail closed with the
    provisioning hint; after it (CpSandboxOffline account + WFP user-SID
    filters + firewall default-deny rules + deny-read ACLs on sensitive
    profile roots), postures relaunch commands as that account (`run-net`)
    and egress is enforced for real.
  - The loopback proxy span 48100-48199 is permanently exempted in the WFP
    complement; the net proxy must bind inside it when provisioned.
  - wsl-bwrap outranks win32-acl in detection because it confines network
    without any provisioning.
- **Sub-agent tool sets are a curated registry** (explore = read + research;
  worker = that plus write/execute) — not an open plugin free-for-all.
- **Prompt cache:** keep a stable prefix for providers with implicit caching;
  Anthropic uses explicit cache-control breakpoints. Do not rewrite already-sent
  tool_result bodies mid-run by default (truncate/spill before first send);
  mid-history prune/fold is opt-in because it busts the cached prefix.
- **Usage lanes are billing lanes, not prompt size.** `UsageInfo.input` is the
  full-price uncached delta only; anything measuring CONTEXT SIZE (window
  utilization, compaction pressure, calibration, cache-warm cost baselines)
  must use `promptTokens` or the `input + cacheRead + cacheWrite` lane sum.
  In a warm-cache session `input` collapses to a few percent of the real
  prompt — consumers that read it alone under-measure by an order of
  magnitude. Cost accounting is the exception: it wants the lanes separate.
- **Session durability is write-ahead and kernel-locked.** A session's single
  writer holds a kernel file lock (`flock` / `LockFileEx`); liveness comes from
  the lock, never a heartbeat, and a live stalled writer is never reclaimed. A
  failed JSONL append truncates back to its pre-append length before anything
  else writes; if truncation fails the session stops writing and says so.
- **Project files load only through project trust**, which defaults to `ask`
  (headless declines). A repository layer cannot redirect credentials or loosen
  security; project-sourced hooks/MCP/plugins also keep their own content-approval
  gates. The display path and the load path share one resolver.
- **Network egress defaults to controlled.** In sandboxed modes the default is a
  local allowlist proxy where the backend can enforce it, otherwise denied;
  direct full egress is never the silent fallback. Sandbox escalation is
  per-capability and user-approved.
- **Sub-agent work enters through one admission lease**, which owns depth,
  concurrency, total-spawn, cost, and cancellation limits; permission rules are
  clamped to the parent and never widened by delegation.
- **Plugin runtimes default to an isolated worker**, and the worker runs inside
  the OS sandbox; an unavailable isolation layer fails closed rather than
  silently loading third-party code in-process.

- **Daemon hosting converges to the newest build by build-time voting,** not
  first-come-first-served: packaged artifacts embed `buildTime`/`buildSha` via
  bundler define (scripts/package/*), the daemon advertises them in serve.json,
  and `discoverOrSpawnDaemon` (protocol engineConnect) probes candidate binaries
  (`--build-info`) and replaces a strictly-older daemon. Equal never replaces
  (no oscillation); dev builds (buildTime 0) never participate in either
  direction; mtime comparison is the legacy fallback only when no side carries
  build info. Do not reintroduce mtime- or startedAt-based freshness comparisons
  across distribution channels — they cannot compare unlike binaries.

## Supply chain

Installs in this repo treat lifecycle scripts as hostile until reviewed:
`scripts/lifecycle-whitelist.json` is the only set of dependencies allowed to
run preinstall/install/postinstall. CI installs with `--ignore-scripts` and
then runs `node scripts/rebuild-whitelisted.mjs`; the engineering gate fails
when a non-whitelisted dependency carries install-time scripts. If you add or
bump a dependency and the gate fires, review the script's behavior and either
whitelist it with a reason or choose a different dependency. Releases are
layered: build jobs produce artifacts, a separate attest job mints
provenance (`gh attestation verify <artifact> --repo dtssv/CodePilot`), and
the release ships `SHA256SUMS.txt` covering every asset.

## Commands

```bash
# Build / check
corepack pnpm --filter @codepilot/core build
corepack pnpm --filter @codepilot/core test
corepack pnpm -r typecheck

# Hot-path benchmarks (synthetic corpus, never touches real user state)
node scripts/bench/bench.mjs   # --json for machine output, --only=<group> to filter
# Before/after verdicts MUST be interleaved same-process measurements: this
# machine's cross-run noise swings untouched benchmarks by up to 2x.

# Dev
corepack pnpm --filter @codepilot/tui dev
corepack pnpm --filter @codepilot/desktop start

# Package CLI (unified binary → dist/release/cli/)
PACKAGE_TARGETS=mac corepack pnpm package:cli
CODEPILOT_DIST_DIR=dist/release scripts/install.sh   # → ~/.codepilot/bin

# Package Desktop (embeds apps/web/dist; separate from CLI install)
PACKAGE_TARGETS=mac node scripts/package/desktop.mjs
# Install: copy dist/release/desktop/mac-arm64/CodePilot\ Agent.app → /Applications
# then: xattr -dr com.apple.quarantine "/Applications/CodePilot Agent.app"
```

`package:cli` updates the CLI/daemon binary only. **Desktop App embeds its own
web UI** — UI fixes for the App require `package:desktop` (and reinstalling the
`.app`), not only `package:cli`.

Local install from a build: `CODEPILOT_DIST_DIR=dist/release`. Smoke a
node-free binary with a minimal `PATH` that still includes `~/.codepilot/bin`.

## Packaging pitfalls (unified binary)

- Prefer **static** imports for modules that must bind `node:http` or embed
  `with { type: "file" }` assets inside a Bun `--compile` binary; nested dynamic
  `import()` can drop those in the compiled artifact.
- In a compiled binary, modules share one `import.meta.url` / entry identity —
  do not assume a nested module can detect “am I the process entry?” the same
  way as under `bun run`.
- Native addons are host-arch; cross-compile of JS does not fix
  `better_sqlite3.node` — build each target on a matching runner when shipping.
- **Bun-compiled binaries can never load better-sqlite3** — Bun refuses the
  dlopen (`ERR_DLOPEN_FAILED`, oven-sh/bun#4290), so shipping the `.node` as a
  sidecar is pointless. Runtime-dependent loading in
  `session-store/derivedIndex.ts` uses Bun's builtin `bun:sqlite` inside the
  binary (API-compatible, FTS5+trigram verified), better-sqlite3 under
  plain Node, and node:sqlite as the final fallback. The fallback is
  load-bearing for the DESKTOP daemon: Electron embeds a node whose ABI
  never matches the prebuilt better-sqlite3 addon, so the native require
  always fails there — node:sqlite (flagless since node 22.5, FTS5+trigram
  verified) is the only backend that can ever open the index in the
  installed app. node:sqlite binds strictly (booleans/undefined throw),
  so the adapter normalizes bind parameters at the boundary. Do not re-add addon-copying packaging steps for it.
- **The bun:sqlite adapter in `session-store/derivedIndex.ts` must implement
  the full better-sqlite3 surface the module uses** — including
  `transaction()`. A missing method does not fail loudly: the reconcile
  transaction throws inside the fail-soft swallow, the index never populates,
  and every `session/list` silently degrades to a full-corpus scan
  (seconds per call in real homes). Vitest runs under node+better-sqlite3,
  so this class of break is invisible to the suite — smoke the adapter under
  `bun` when editing it.
- Smoke-testing the packaged `.app` from a shell inside a Devin CLI session:
  `unset ELECTRON_RUN_AS_NODE` first (or `env -u ELECTRON_RUN_AS_NODE open -n ...`).
  The Devin process exports it, and the inherited var makes Electron run as plain
  Node — the app exits instantly with code 0 and no output, looking exactly like
  a broken build. On Windows the same applies when launching `CodePilot Agent.exe`
  — the var must be removed from the launching process environment.
- On Windows hosts with enterprise DLP/AV, **process creation costs 400-600ms
  per spawn** (every child is scanned, serialized through the driver). Any design
  that shells out per-operation (git probes, sandbox probes, `which` lookups)
  must cache aggressively, parallelize speculatively, or prefer pure-JS/file-read
  alternatives — serial spawn chains are the dominant cold-start cost on such
  machines, dwarfing all file I/O. Measure with `CODEPILOT_SESSION_TIMING=1`.
- On hosts running a **transparent-encryption driver** (enterprise DLP
  products), files under `dist/` can end up as `%TSD-Header` ciphertext on disk
  (sizes padded to 8192 multiples) depending on which process wrote them, while
  trusted reads return plaintext. Symptom: typecheck/build fails on `.d.ts`
  files whose content is binary. Remedy: delete the ciphertext files and
  rebuild; scan with a raw-bytes reader (`%TSD-Header` magic in the first 32
  bytes). The desktop pack already defends the asar path against this
  (`asar-pack.mjs` plaintext resealing) — do not bypass its probe.
- `scripts/package/cli.mjs` spawns `corepack` as a child process; on Windows
  hosts where node no longer bundles corepack, a `corepack.cmd` shim must exist
  in a PATH directory visible to cmd-style spawns (a bash-only shim is
  invisible). The same applies to `bun`: `findBun` probes without a shell, so
  npm-installed `.cmd` shims do not resolve — place the real `bun.exe` at
  `~/.bun/bin/bun.exe` (the script's canonical fallback).

## Style

- Match local patterns: TypeScript ESM, existing lint/format (`biome`), existing
  test layout (vitest under each package).
- Comments and test names must be timeless and self-contained: never reference
  work-item ids, plan documents, task trackers, or the change's own history
  ("the old switch", "used to", "until now"). Explain what the code does and
  why in terms that stay true after the work that produced it is forgotten.
- Prefer small, focused diffs. Do not refactor unrelated code or add docs the
  user did not ask for.
- Do not commit unless the user asks. When committing, use the repository's
  configured git identity as-is — never override author/committer with a
  tool- or agent-specific identity, even for a single commit.
- `docs/` is gitignored deliberately: never commit it, never force-add
  (`git add -f`) ignored files.

## Project memory

This file and `CODEPILOT.md` (when present) are loaded as project instructions
by the agent (`packages/core` memory). Update rules here when durable process
or architecture constraints change; put ephemeral notes elsewhere.

## Design language

- Never mint user-facing copy in a client; add it to the shared copy
  functions in `packages/ui-kit` and render that.
- Run `corepack pnpm --filter web check:i18n` after touching UI strings.

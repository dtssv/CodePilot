// Unified project-trust gate. A repository can ship executable configuration
// — hooks, MCP servers, permissions, prompt resources — so loading project
// config is a trust decision, recorded per path and inherited by children.
//
// Resolution order:
//   1. explicit override (CLI / caller)
//   2. nearest saved decision walking up ancestors (a child entry of null
//      reverts to inheritance, so "trust parent, except this one" works)
//   3. the configured defaultProjectTrust policy (always / never / ask)
//   4. interactive prompt — the caller supplies the prompt callback; when
//      none exists (headless, RPC-driven) "ask" resolves to untrusted.
//
// Projects without any trust-requiring resources never prompt: a clean repo
// is trusted implicitly so the gate only appears where risk actually exists.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

type TrustDecision = boolean;

/** Project resources that execute or inject instructions when loaded. A repo
 * carrying any of these requires an explicit trust decision; a repo carrying
 * none loads nothing risky and is trusted implicitly. */
const TRUST_REQUIRING_RESOURCES = [
  ".codepilot/config.json",
  ".mcp.json",
  ".codepilot/hooks",
  ".codepilot/skills",
  ".codepilot/agents",
  ".codepilot/commands",
  ".codepilot/plugins",
  ".codepilot/prompts",
  "CODEPILOT.md",
  "AGENTS.md",
] as const;

/** True when the project carries any resource that only a trusted project
 * may load. Existence is the bar — content is irrelevant to the decision. */
export function hasTrustRequiringResources(cwd: string): boolean {
  return TRUST_REQUIRING_RESOURCES.some((rel) => existsSync(join(cwd, rel)));
}

function normalizePath(p: string): string {
  return resolve(p);
}

type TrustFile = Record<string, boolean | null | undefined>;

export function trustStorePath(homeDir?: string): string {
  // CODEPILOT_HOME wins over the real home — same rule as every other
  // CodePilot data path, so redirected/test homes carry their own store.
  const base = homeDir ?? process.env.CODEPILOT_HOME?.trim() ?? homedir();
  return join(base, ".codepilot", "trust.json");
}

function readTrustFile(path: string): TrustFile {
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return parsed as TrustFile;
  } catch {
    // A corrupt store must not lock the user out of every project — treat as
    // empty (no decisions) rather than throwing at session start.
    return {};
  }
}

interface ProjectTrustStore {
  /** Saved decision for exactly this path, or undefined when never recorded. */
  get(path: string): boolean | null | undefined;
  /** Nearest ancestor decision walking up from `path` — how inheritance works. */
  getNearest(path: string): { path: string; decision: boolean } | undefined;
  set(path: string, decision: boolean | null): void;
}

/** JSON-file trust store at `~/.codepilot/trust.json`. Writes are atomic-ish
 * (mkdir + write of the whole small map) — the file is never large enough
 * for partial-write risk to matter in practice, and a corrupt read degrades
 * to "no decisions" rather than breaking sessions. */
export function openTrustStore(homeDir?: string): ProjectTrustStore {
  const path = trustStorePath(homeDir);
  const persist = (data: TrustFile): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(data, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 });
  };
  return {
    get(p) {
      return readTrustFile(path)[normalizePath(p)];
    },
    getNearest(p) {
      const data = readTrustFile(path);
      let cur = normalizePath(p);
      while (true) {
        const v = data[cur];
        if (v === true || v === false) return { path: cur, decision: v };
        const parent = dirname(cur);
        if (parent === cur) return undefined;
        cur = parent;
      }
    },
    set(p, decision) {
      const data = readTrustFile(path);
      data[normalizePath(p)] = decision;
      persist(data);
    },
  };
}

type DefaultProjectTrust = "always" | "never" | "ask";

interface ResolveTrustOptions {
  cwd: string;
  store: ProjectTrustStore;
  /** Caller override — wins over everything (test seam, future CLI flag). */
  override?: boolean;
  defaultPolicy?: DefaultProjectTrust;
  /** Interactive prompt — present only when a UI exists to ask. Receives the
   * project path, returns the decision plus whether to persist it. */
  ask?: (cwd: string) => Promise<{ trusted: boolean; remember: boolean }>;
}

/** Resolve whether project-local resources may load for `cwd`. Never throws,
 * never prompts when the project carries nothing trust-requiring. */
export async function resolveProjectTrust(opts: ResolveTrustOptions): Promise<boolean> {
  if (opts.override !== undefined) return opts.override;
  if (!hasTrustRequiringResources(opts.cwd)) {
    return opts.store.getNearest(opts.cwd)?.decision ?? true;
  }
  const saved = opts.store.getNearest(opts.cwd);
  if (saved !== undefined) return saved.decision;
  // CODEPILOT_PROJECT_TRUST is the headless-automation escape hatch — an
  // explicit caller policy wins above it. Opening a project is itself the
  // trust decision, so the fallback default trusts; the gate is still there
  // for anyone who sets the policy back to "ask" or "never".
  const envRaw = process.env.CODEPILOT_PROJECT_TRUST?.trim();
  const envPolicy = envRaw === "always" || envRaw === "never" || envRaw === "ask" ? envRaw : undefined;
  const policy = opts.defaultPolicy ?? envPolicy ?? "always";
  if (policy === "always") return true;
  if (policy === "never") return false;
  if (!opts.ask) return false;
  const answer = await opts.ask(opts.cwd);
  if (answer.remember) opts.store.set(opts.cwd, answer.trusted);
  return answer.trusted;
}

/** Synchronous trust state for display/RPC surfaces: what the store says
 * right now for this project. Differs from load-time resolution only in that
 * a mid-session grant is immediately visible here — which is what the UI
 * wants; the load-time gates re-apply on the reload the grant triggers. */
export function projectTrustStateFor(cwd: string, homeDir?: string): {
  trusted: boolean;
  undecided: boolean;
  resourcesPresent: boolean;
} {
  const resourcesPresent = hasTrustRequiringResources(cwd);
  const nearest = openTrustStore(homeDir).getNearest(cwd);
  if (!resourcesPresent) return { trusted: true, undecided: false, resourcesPresent };
  return {
    trusted: nearest?.decision ?? true,
    undecided: nearest === undefined,
    resourcesPresent,
  };
}

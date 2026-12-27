import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import { mergeOne, patchObject } from "./internal.js";
import type { ResolvedCodepilotConfig } from "./load.js";
import { CodepilotConfigSchema } from "./schema.js";

/**
 * Validate a config candidate and return the cleaned object, or throw an
 * `Error` whose message contains a dotted field path for every issue.
 */
export function validateConfig(raw: unknown): ResolvedCodepilotConfig {
  const result = CodepilotConfigSchema.safeParse(raw);
  if (result.success) {
    // zod returns plain objects; ensure the runtime shape matches.
    return result.data as ResolvedCodepilotConfig;
  }
  // Flatten union errors to their most specific cause so the user sees a
  // field path (e.g. mcpServers.bad.command: Required) rather than a bare
  // "Invalid input".
  type IssueShape = { path?: (string | number)[] | undefined; message: string };
  const flattenIssues = (
    issues: Array<{
      code: string;
      path?: (string | number)[] | undefined;
      message: string;
      unionErrors?: Array<{ issues?: IssueShape[] | undefined }> | undefined;
    }>,
  ): IssueShape[] => {
    const out: IssueShape[] = [];
    for (const issue of issues) {
      const firstBranch = issue.unionErrors ? issue.unionErrors[0] : undefined;
      const firstIssue = firstBranch && firstBranch.issues && firstBranch.issues.length > 0 ? firstBranch.issues[0] : undefined;
      out.push(
        firstIssue ?? {
          ...(issue.path !== undefined ? { path: issue.path } : {}),
          message: issue.message,
        },
      );
    }
    return out;
  };
  const lines = flattenIssues(result.error.issues).map((i) => {
    const path = i.path && i.path.length > 0 ? i.path.join(".") : "<root>";
    let message = i.message;
    if (i.message === "Invalid input") {
      message = 'expected a stdio transport (command) or a remote transport (type "http"|"sse" + url)';
    }
    return `  - ${path}: ${message}`;
  });
  throw new Error(`Invalid CodePilot config:\n${lines.join("\n")}`);
}

/**
 * Tolerant variant of {@link validateConfig}: configuration is often edited
 * by hand or written by older builds, and a single malformed entry must never
 * zero out everything else. When strict validation fails, entries whose
 * dotted path roots at a per-entry map (`providers.<id>`) are dropped one at
 * a time and validation retried — a legacy-shaped provider costs that one
 * provider, never the whole file. Structural errors outside salvageable
 * entries still throw, with the original detail.
 */
export function validateConfigTolerant(raw: unknown): {
  config: ResolvedCodepilotConfig;
  dropped: string[];
} {
  try {
    return { config: validateConfig(raw), dropped: [] };
  } catch {
    /* salvage below */
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { config: validateConfig(raw), dropped: [] };
  }
  const dropped: string[] = [];
  const candidate: Record<string, unknown> = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;
  // Bounded loop: each iteration removes at least one entry, so termination
  // is guaranteed by the entry count.
  for (let attempt = 0; attempt < 50; attempt++) {
    const result = CodepilotConfigSchema.safeParse(candidate);
    if (result.success) {
      return { config: result.data as ResolvedCodepilotConfig, dropped };
    }
    const salvageable = result.error.issues
      .map((issue) => issue.path)
      .filter((path): path is (string | number)[] => Array.isArray(path) && path.length >= 2 && path[0] === "providers")
      .map((path) => String(path[1]));
    if (salvageable.length === 0) break;
    const victim = salvageable[0];
    if (victim === undefined) break;
    const providers = candidate.providers as Record<string, unknown> | undefined;
    if (!providers || !(victim in providers)) break;
    delete providers[victim];
    dropped.push(`providers.${victim}`);
  }
  // Nothing more to salvage — surface the strict error for the remaining
  // shape rather than silently serving defaults.
  return { config: validateConfig(candidate), dropped };
}

// ---------------------------------------------------------------------------
// Layered merge
// ---------------------------------------------------------------------------

/**
 * Layered, type-aware merge. Scalars: override wins. Arrays: concatenated.
 * mcpServers: deep-merged per-key. Nested objects: shallow-merged key-by-key.
 */
export function mergeConfig(base: Partial<CodepilotConfig> | undefined, override: Partial<CodepilotConfig> | undefined): CodepilotConfig {
  const layers = [base, override];
  let out: Record<string, unknown> = {};
  for (const layer of layers) {
    if (!layer) continue;
    out = mergeOne(out, layer as Record<string, unknown>);
  }
  return out as CodepilotConfig;
}

// ---------------------------------------------------------------------------
// Profile composition + JSON merge-patch
// ---------------------------------------------------------------------------

/**
 * Resolve the active profile over the base via {@link mergeConfig}.
 * Composition: defaults < managed < user < repo < env < caller < profile < patch.
 * Profiles are flat. Returns input unchanged when none active; throws if unknown.
 */
export function resolveProfile(config: ResolvedCodepilotConfig, name?: string): ResolvedCodepilotConfig {
  const profileName = name ?? config.activeProfile;
  if (!profileName) return config;
  const profiles = config.profiles;
  const profile = profiles?.[profileName];
  if (!profile) {
    const known = profiles ? Object.keys(profiles) : [];
    throw new Error(
      `Unknown config profile "${profileName}". ${known.length > 0 ? `Known profiles: ${known.join(", ")}.` : `No "profiles" are defined in the config.`}`,
    );
  }
  // Strip meta keys from both sides before merging: the profile name has
  // been resolved, and profiles must not recursively activate profiles.
  const { profiles: _baseProfiles, ...baseRest } = config;
  const { profiles: _p, activeProfile: _a, ...profileRest } = profile as ResolvedCodepilotConfig;
  const merged = mergeOne(baseRest as Record<string, unknown>, profileRest as Record<string, unknown>);
  return {
    ...(merged as ResolvedCodepilotConfig),
    profiles,
    activeProfile: profileName,
  };
}

/**
 * Apply a JSON merge-patch (RFC 7386-ish). Objects merge recursively;
 * scalars/arrays replace wholesale (patch arrays do NOT concatenate);
 * `null` deletes the key. Both inputs immutable; a fresh object returned.
 */
export function applyConfigPatch(config: ResolvedCodepilotConfig, patch: Record<string, unknown>): ResolvedCodepilotConfig {
  return patchObject(config as Record<string, unknown>, patch) as ResolvedCodepilotConfig;
}

// ---------------------------------------------------------------------------
// Environment variable layer
// ---------------------------------------------------------------------------

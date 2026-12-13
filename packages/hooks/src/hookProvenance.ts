// Runtime-injected hook provenance fallback. Config/plugin discovery annotate
// entries before they reach the engine; embedder-supplied configs bypass those
// paths, so the engine applies this trusted-boundary fallback.

import type { HookEntryConfig } from "@codepilot/contracts/hooks.js";

export function withRuntimeHookProvenance(
  entries: readonly HookEntryConfig[] | undefined,
): HookEntryConfig[] {
  return (entries ?? []).map((entry) =>
    entry.provenance
      ? { ...entry }
      : { ...entry, provenance: { kind: "runtime" as const } },
  );
}

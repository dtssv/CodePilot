// config/internal.ts — shared merge/managed-enforcement internals (not in the public barrel).
import type { HookProvenance } from "@codepilot/contracts/hooks.js";

export type HookProvenanceValue = HookProvenance;

export function annotateHookProvenance(
  value: unknown,
  provenance: HookProvenanceValue,
  preserveExisting = false,
): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const obj = value as Record<string, unknown>;
  const hooks = obj.hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return value;
  const outHooks: Record<string, unknown> = {};
  for (const [event, entries] of Object.entries(hooks as Record<string, unknown>)) {
    outHooks[event] = Array.isArray(entries)
      ? entries.map((entry) => {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
          const rec = entry as Record<string, unknown>;
          if (preserveExisting && rec.provenance) return entry;
          return { ...rec, provenance };
        })
      : entries;
  }
  return { ...obj, hooks: outHooks };
}

function mergeHooks(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [event, entries] of Object.entries(override)) {
    const existing = out[event];
    out[event] = Array.isArray(existing) && Array.isArray(entries)
      ? [...existing, ...entries]
      : entries;
  }
  return out;
}

export function mergeOne(
  base: Record<string, unknown>,
  override: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, overrideVal] of Object.entries(override)) {
    const baseVal = out[key];
    if (key === "hooks" && baseVal && overrideVal &&
        typeof baseVal === "object" && !Array.isArray(baseVal) &&
        typeof overrideVal === "object" && !Array.isArray(overrideVal)) {
      out[key] = mergeHooks(
        baseVal as Record<string, unknown>,
        overrideVal as Record<string, unknown>,
      );
    } else if (
      baseVal && overrideVal &&
      typeof baseVal === "object" && !Array.isArray(baseVal) &&
      typeof overrideVal === "object" && !Array.isArray(overrideVal)
    ) {
      out[key] = mergeOne(baseVal as Record<string, unknown>, overrideVal as Record<string, unknown>);
    } else if (
      (key === "autoApprove" || key === "writablePaths" || key === "readablePaths") &&
      Array.isArray(baseVal) &&
      Array.isArray(overrideVal)
    ) {
      out[key] = [...baseVal, ...overrideVal];
    } else if (key === "mcpServers" && baseVal && overrideVal &&
               typeof baseVal === "object" && typeof overrideVal === "object") {
      out[key] = { ...(baseVal as Record<string, unknown>), ...(overrideVal as Record<string, unknown>) };
    } else if (key === "permissions" && baseVal && overrideVal &&
               typeof baseVal === "object" && typeof overrideVal === "object") {
 // Permission rules layer additively across user/project/local:
 // deny unions (absolute), allow/ask also union so a project can
 // extend the user's allow-list without redeclaring it.
      const bp = baseVal as Record<string, unknown>;
      const op = overrideVal as Record<string, unknown>;
      const merged: Record<string, unknown> = {};
      for (const eff of ["allow", "ask", "deny"]) {
        const a = Array.isArray(bp[eff]) ? (bp[eff] as string[]) : [];
        const b = Array.isArray(op[eff]) ? (op[eff] as string[]) : [];
        merged[eff] = [...a, ...b];
      }
      out[key] = merged;
    } else {
      out[key] = overrideVal;
    }
  }
  return out;
}

export function patchObject(
  base: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, patchVal] of Object.entries(patch)) {
    if (patchVal === null) {
      delete out[key];
      continue;
    }
    const baseVal = out[key];
    if (isPlainObject(baseVal) && isPlainObject(patchVal)) {
      out[key] = patchObject(baseVal, patchVal);
    } else {
      out[key] = patchVal;
    }
  }
  return out;
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const WORKSPACE_BOUNDARY_RANK: Record<string, number> = {
  ask: 0,
  "deny-write": 1,
  "deny-read-write": 2,
};

const WORKSPACE_BOUNDARY_READ_RANK: Record<string, number> = {
  allow: 0,
  ask: 1,
};

const NETWORK_APPROVAL_RANK: Record<string, number> = {
  full: 0,
  ask: 1,
};

function deepEqualUnknown(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, index) => deepEqualUnknown(value, b[index]));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const aEntries = Object.entries(a as Record<string, unknown>);
    const bRecord = b as Record<string, unknown>;
    const bKeys = Object.keys(bRecord);
    return aEntries.length === bKeys.length &&
      aEntries.every(([key, value]) =>
        Object.hasOwn(bRecord, key) && deepEqualUnknown(value, bRecord[key]),
      );
  }
  return false;
}

export function enforceManagedHooks(
  managedLayer: Record<string, unknown>,
  resolved: Record<string, unknown>,
): void {
  const mh = managedLayer.hooks;
  if (!mh || typeof mh !== "object" || Array.isArray(mh)) return;
  const managedHooks = mh as Record<string, unknown>;
  const existing =
    resolved.hooks && typeof resolved.hooks === "object" && !Array.isArray(resolved.hooks)
      ? { ...(resolved.hooks as Record<string, unknown>) }
      : {};

  for (const [event, managedEntries] of Object.entries(managedHooks)) {
    if (!Array.isArray(managedEntries) || managedEntries.length === 0) continue;
    const current = Array.isArray(existing[event]) ? existing[event] : [];
    const rest: unknown[] = [];
    for (const entry of current) {
      if (!managedEntries.some((managedEntry) => deepEqualUnknown(managedEntry, entry))) {
        rest.push(entry);
      }
    }
    existing[event] = [...managedEntries, ...rest];
  }
  resolved.hooks = existing;
}

export function enforceManagedPermissions(
  managedLayer: Record<string, unknown>,
  resolved: Record<string, unknown>,
): void {
  const mp = managedLayer.permissions;
  if (!mp || typeof mp !== "object" || Array.isArray(mp)) return;
  const managedPerms = mp as Record<string, unknown>;
  const existing =
    resolved.permissions && typeof resolved.permissions === "object" && !Array.isArray(resolved.permissions)
      ? { ...(resolved.permissions as Record<string, unknown>) }
      : {};

  for (const bucket of ["deny", "ask"] as const) {
    const managedList = managedPerms[bucket];
    if (!Array.isArray(managedList) || managedList.length === 0) continue;
    const current = Array.isArray(existing[bucket]) ? existing[bucket] : [];
    const seen = new Set<unknown>();
    const merged: unknown[] = [];
    for (const item of [...managedList, ...current]) {
      if (!seen.has(item)) {
        seen.add(item);
        merged.push(item);
      }
    }
    existing[bucket] = merged;
  }

  if (typeof managedPerms.workspaceBoundary === "string") {
    const mRank = WORKSPACE_BOUNDARY_RANK[managedPerms.workspaceBoundary];
    const rRank =
      typeof existing.workspaceBoundary === "string"
        ? WORKSPACE_BOUNDARY_RANK[existing.workspaceBoundary]
        : -1;
    if (mRank !== undefined && (rRank === undefined || rRank < mRank)) {
      existing.workspaceBoundary = managedPerms.workspaceBoundary;
    }
  }

  if (typeof managedPerms.workspaceBoundaryRead === "string") {
    const mRank = WORKSPACE_BOUNDARY_READ_RANK[managedPerms.workspaceBoundaryRead];
    const rRank =
      typeof existing.workspaceBoundaryRead === "string"
        ? WORKSPACE_BOUNDARY_READ_RANK[existing.workspaceBoundaryRead]
        : -1;
    if (mRank !== undefined && (rRank === undefined || rRank < mRank)) {
      existing.workspaceBoundaryRead = managedPerms.workspaceBoundaryRead;
    }
  }

  if (typeof managedPerms.network === "string") {
    const mRank = NETWORK_APPROVAL_RANK[managedPerms.network];
    const rRank =
      typeof existing.network === "string" ? NETWORK_APPROVAL_RANK[existing.network] : -1;
    if (mRank !== undefined && (rRank === undefined || rRank < mRank)) {
      existing.network = managedPerms.network;
    }
  }

  resolved.permissions = existing;
}

#!/usr/bin/env node
// Workspace package direction gate. Physical extraction is meaningful only if
// leaf packages cannot grow upward dependencies again; this freezes the DAG at
// package.json level rather than relying on review prose.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

// Exact workspace-dependency allowances for the kernel chain. Apps are
// measured for cycles but not constrained to a single shape: a host may
// compose core/protocol/web/ui-kit according to its distribution needs.
const ALLOWED = new Map([
  ["@codepilot/contracts", new Set()],
  ["@codepilot/paths", new Set()],
  ["@codepilot/jsonstream", new Set()],
  ["@codepilot/filechange", new Set(["@codepilot/contracts", "@codepilot/paths"])],
  ["@codepilot/session-store", new Set(["@codepilot/contracts", "@codepilot/paths", "@codepilot/telemetry"])],
  ["@codepilot/trust", new Set(["@codepilot/contracts"])],
  ["@codepilot/sandbox", new Set(["@codepilot/contracts", "@codepilot/paths", "@codepilot/trust"])],
  ["@codepilot/permissions", new Set(["@codepilot/contracts", "@codepilot/paths", "@codepilot/sandbox"])],
  ["@codepilot/providers", new Set(["@codepilot/contracts", "@codepilot/paths", "@codepilot/trust"])],
  ["@codepilot/context", new Set(["@codepilot/contracts", "@codepilot/paths", "@codepilot/providers", "@codepilot/session-store"])],
  ["@codepilot/telemetry", new Set(["@codepilot/contracts", "@codepilot/trust"])],
  ["@codepilot/hooks", new Set(["@codepilot/contracts", "@codepilot/sandbox"])],
  ["@codepilot/workspace", new Set(["@codepilot/contracts", "@codepilot/paths", "@codepilot/sandbox", "@codepilot/session-store"])],
  ["@codepilot/mcp", new Set(["@codepilot/contracts", "@codepilot/paths", "@codepilot/sandbox", "@codepilot/trust"])],
  ["@codepilot/environment", new Set()],
  ["@codepilot/gitops", new Set()],
  ["@codepilot/memory", new Set(["@codepilot/contracts", "@codepilot/paths", "@codepilot/trust", "@codepilot/gitops"])],
  ["@codepilot/skills", new Set(["@codepilot/contracts", "@codepilot/paths", "@codepilot/providers", "@codepilot/telemetry", "@codepilot/trust"])],
  ["@codepilot/system-prompt", new Set(["@codepilot/context", "@codepilot/contracts", "@codepilot/environment", "@codepilot/memory", "@codepilot/skills"])],
  ["@codepilot/toolkernel", new Set(["@codepilot/contracts", "@codepilot/hooks", "@codepilot/mcp", "@codepilot/paths", "@codepilot/permissions", "@codepilot/providers", "@codepilot/sandbox", "@codepilot/telemetry", "@codepilot/workspace"])],
  ["@codepilot/agentkernel", new Set(["@codepilot/contracts", "@codepilot/hooks", "@codepilot/permissions", "@codepilot/toolkernel", "@codepilot/workspace"])],
  ["@codepilot/agentloop", new Set(["@codepilot/agentkernel", "@codepilot/context", "@codepilot/jsonstream", "@codepilot/contracts", "@codepilot/hooks", "@codepilot/permissions", "@codepilot/providers", "@codepilot/telemetry", "@codepilot/toolkernel"])],
  ["@codepilot/plugins", new Set(["@codepilot/agentkernel", "@codepilot/contracts", "@codepilot/hooks", "@codepilot/mcp", "@codepilot/session-store", "@codepilot/toolkernel", "@codepilot/trust"])],
  ["@codepilot/subagent", new Set(["@codepilot/agentloop", "@codepilot/context", "@codepilot/contracts", "@codepilot/gitops", "@codepilot/hooks", "@codepilot/memory", "@codepilot/paths", "@codepilot/permissions", "@codepilot/providers", "@codepilot/sandbox", "@codepilot/session-store", "@codepilot/skills", "@codepilot/telemetry", "@codepilot/toolkernel", "@codepilot/tools", "@codepilot/trust", "@codepilot/workspace"])],
  ["@codepilot/tools", new Set(["@codepilot/agentkernel", "@codepilot/contracts", "@codepilot/hooks", "@codepilot/mcp", "@codepilot/memory", "@codepilot/paths", "@codepilot/permissions", "@codepilot/providers", "@codepilot/sandbox", "@codepilot/session-store", "@codepilot/skills", "@codepilot/toolkernel", "@codepilot/trust", "@codepilot/workspace"])],
  ["@codepilot/core", new Set(["@codepilot/contracts", "@codepilot/paths", "@codepilot/session-store", "@codepilot/trust", "@codepilot/sandbox", "@codepilot/permissions", "@codepilot/providers", "@codepilot/context", "@codepilot/telemetry", "@codepilot/hooks", "@codepilot/workspace", "@codepilot/mcp", "@codepilot/environment", "@codepilot/gitops", "@codepilot/memory", "@codepilot/skills", "@codepilot/system-prompt", "@codepilot/toolkernel", "@codepilot/agentkernel", "@codepilot/agentloop", "@codepilot/tools", "@codepilot/subagent", "@codepilot/plugins", "@codepilot/browser"])],
  ["@codepilot/protocol", new Set(["@codepilot/contracts", "@codepilot/core", "@codepilot/filechange", "@codepilot/telemetry"])],
  ["@codepilot/sdk", new Set(["@codepilot/core", "@codepilot/protocol"])],
  ["@codepilot/evals", new Set(["@codepilot/core"])],
  ["@codepilot/ui-kit", new Set(["@codepilot/contracts", "@codepilot/filechange", "@codepilot/jsonstream"])],
  // Controlled-browser leaf: tool shells need the kernel contract, snapshot
  // sanitization reuses the MCP untrusted-text pipe, config types live in
  // contracts. No upward edges — session/core compose it.
  ["@codepilot/browser", new Set(["@codepilot/contracts", "@codepilot/toolkernel", "@codepilot/mcp"])],
]);

// Category layer order from the package-structure plan. The exact ALLOWED map
// remains the precise edge budget; categories are the coarser anti-inversion
// rule that a future whitelist edit cannot accidentally erase. Lower numbers
// are lower layers. Equal-category edges are legal only from a later rank to
// an earlier rank, so intra-category order stays a DAG instead of degenerating
// into a mutually recursive blob.
const CATEGORY = new Map([
  ["@codepilot/contracts", { tier: 1, rank: 0 }],
  ["@codepilot/paths", { tier: 1, rank: 1 }],
  ["@codepilot/environment", { tier: 1, rank: 2 }],
  ["@codepilot/gitops", { tier: 1, rank: 3 }],
  ["@codepilot/jsonstream", { tier: 1, rank: 4 }],
  ["@codepilot/filechange", { tier: 1, rank: 5 }],

  ["@codepilot/trust", { tier: 2, rank: 0 }],
  ["@codepilot/telemetry", { tier: 2, rank: 1 }],
  ["@codepilot/sandbox", { tier: 2, rank: 2 }],
  ["@codepilot/permissions", { tier: 2, rank: 3 }],
  ["@codepilot/hooks", { tier: 2, rank: 4 }],

  ["@codepilot/session-store", { tier: 3, rank: 0 }],
  ["@codepilot/memory", { tier: 3, rank: 1 }],
  ["@codepilot/mcp", { tier: 3, rank: 2 }],
  ["@codepilot/providers", { tier: 3, rank: 3 }],
  ["@codepilot/skills", { tier: 3, rank: 4 }],
  ["@codepilot/ui-kit", { tier: 3, rank: 5 }],
  ["@codepilot/workspace", { tier: 3, rank: 6 }],

  ["@codepilot/context", { tier: 4, rank: 0 }],
  ["@codepilot/toolkernel", { tier: 4, rank: 1 }],
  ["@codepilot/agentkernel", { tier: 4, rank: 2 }],
  ["@codepilot/agentloop", { tier: 4, rank: 3 }],

  ["@codepilot/tools", { tier: 5, rank: 0 }],
  ["@codepilot/subagent", { tier: 5, rank: 1 }],
  ["@codepilot/plugins", { tier: 5, rank: 2 }],
  ["@codepilot/system-prompt", { tier: 5, rank: 3 }],
  ["@codepilot/browser", { tier: 5, rank: 4 }],

  ["@codepilot/core", { tier: 6, rank: 0 }],
  ["@codepilot/protocol", { tier: 6, rank: 1 }],
  ["@codepilot/evals", { tier: 6, rank: 1 }],
  ["@codepilot/sdk", { tier: 6, rank: 2 }],
]);

function validateCategories(graph) {
  const failures = [];
  for (const [name, deps] of graph) {
    const owner = CATEGORY.get(name);
    if (!owner) continue; // apps compose distribution-specific surfaces
    for (const dep of deps) {
      const target = CATEGORY.get(dep);
      if (!target) continue;
      if (target.tier > owner.tier) {
        failures.push(`${name} crosses upward from tier ${owner.tier} to tier ${target.tier} via ${dep}`);
      } else if (target.tier === owner.tier && target.rank >= owner.rank) {
        failures.push(`${name} has an intra-tier backward/sibling edge to ${dep} (tier ${owner.tier})`);
      }
    }
  }
  return failures;
}

function packageJsons() {
  const out = [];
  for (const group of ["packages", "apps"]) {
    const base = join(root, group);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = join(base, entry.name, "package.json");
      if (existsSync(file)) out.push(file);
    }
  }
  return out;
}

function workspaceDeps(pkg) {
  const out = new Set();
  for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    for (const [name, spec] of Object.entries(pkg[section] ?? {})) {
      if (typeof spec === "string" && spec.startsWith("workspace:")) out.add(name);
    }
  }
  return out;
}

export function validate(graph) {
  const failures = [];
  for (const [name, deps] of graph) {
    const allowed = ALLOWED.get(name);
    if (!allowed) continue;
    for (const dep of deps) {
      if (!allowed.has(dep)) {
        failures.push(`${name} may not depend on ${dep}; allowed: ${[...allowed].join(", ") || "(none)"}`);
      }
    }
  }
  failures.push(...validateCategories(graph));

  // Cycle detection over every workspace package, apps included.
  const visiting = new Set();
  const done = new Set();
  const stack = [];
  const visit = (name) => {
    if (done.has(name)) return;
    if (visiting.has(name)) {
      const at = stack.indexOf(name);
      failures.push(`workspace dependency cycle: ${[...stack.slice(at), name].join(" -> ")}`);
      return;
    }
    visiting.add(name);
    stack.push(name);
    for (const dep of graph.get(name) ?? []) {
      if (graph.has(dep)) visit(dep);
    }
    stack.pop();
    visiting.delete(name);
    done.add(name);
  };
  for (const name of graph.keys()) visit(name);
  return failures;
}

// In-memory self-test: the exact forbidden upward edge and a cycle must both
// be caught, or the gate could rot into a no-op.
{
  const bad = new Map([
    ["@codepilot/contracts", new Set(["@codepilot/core"])],
    ["@codepilot/core", new Set()],
  ]);
  if (!validate(bad).some((x) => x.includes("may not depend"))) {
    throw new Error("package-direction self-test did not catch an upward leaf dependency");
  }
  const cyclic = new Map([
    ["a", new Set(["b"])],
    ["b", new Set(["a"])],
  ]);
  if (!validate(cyclic).some((x) => x.includes("cycle"))) {
    throw new Error("package-direction self-test did not catch a cycle");
  }
  const upwardCategory = new Map([
    ["@codepilot/trust", new Set(["@codepilot/agentloop"])],
    ["@codepilot/agentloop", new Set()],
  ]);
  if (!validate(upwardCategory).some((x) => x.includes("crosses upward"))) {
    throw new Error("package-direction self-test did not catch an upward category edge");
  }
  const backwardSibling = new Map([
    ["@codepilot/session-store", new Set(["@codepilot/workspace"])],
    ["@codepilot/workspace", new Set()],
  ]);
  if (!validate(backwardSibling).some((x) => x.includes("intra-tier"))) {
    throw new Error("package-direction self-test did not catch an intra-tier inversion");
  }
  const declared = new Map([...ALLOWED].map(([name, deps]) => [name, new Set(deps)]));
  const inconsistent = validateCategories(declared);
  if (inconsistent.length > 0) {
    throw new Error(`package-direction whitelist is inconsistent with category layers: ${inconsistent.join("; ")}`);
  }
}

const graph = new Map();
for (const file of packageJsons()) {
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  if (!pkg.name) continue;
  graph.set(pkg.name, workspaceDeps(pkg));
}
const failures = validate(graph);
if (failures.length > 0) {
  console.error(`package direction gate violated:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log(`package direction: clean (${graph.size} workspace packages)`);

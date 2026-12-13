#!/usr/bin/env node
// Workspace package direction gate. Physical extraction is meaningful only if
// leaf packages cannot grow upward dependencies again; this freezes the DAG at
// package.json level rather than relying on review prose.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;

// Exact workspace-dependency allowances for the kernel chain. Apps are
// measured for cycles but not constrained to a single shape: a host may
// compose core/protocol/web/ui-kit according to its distribution needs.
const ALLOWED = new Map([
  ["@codepilot/contracts", new Set()],
  ["@codepilot/paths", new Set()],
  ["@codepilot/session-store", new Set(["@codepilot/contracts", "@codepilot/paths"])],
  ["@codepilot/trust", new Set(["@codepilot/contracts"])],
  ["@codepilot/sandbox", new Set(["@codepilot/contracts", "@codepilot/paths", "@codepilot/trust"])],
  ["@codepilot/permissions", new Set(["@codepilot/contracts", "@codepilot/paths", "@codepilot/sandbox"])],
  ["@codepilot/providers", new Set(["@codepilot/contracts", "@codepilot/paths"])],
  ["@codepilot/context", new Set(["@codepilot/contracts", "@codepilot/paths", "@codepilot/providers"])],
  ["@codepilot/telemetry", new Set(["@codepilot/contracts", "@codepilot/trust"])],
  ["@codepilot/hooks", new Set(["@codepilot/contracts", "@codepilot/sandbox"])],
  ["@codepilot/workspace", new Set(["@codepilot/contracts", "@codepilot/paths", "@codepilot/sandbox", "@codepilot/session-store"])],
  ["@codepilot/mcp", new Set(["@codepilot/contracts", "@codepilot/paths", "@codepilot/sandbox", "@codepilot/trust"])],
  ["@codepilot/environment", new Set()],
  ["@codepilot/gitops", new Set()],
  ["@codepilot/memory", new Set(["@codepilot/contracts", "@codepilot/paths", "@codepilot/trust", "@codepilot/gitops"])],
  ["@codepilot/skills", new Set(["@codepilot/contracts", "@codepilot/telemetry", "@codepilot/trust"])],
  ["@codepilot/system-prompt", new Set(["@codepilot/context", "@codepilot/contracts", "@codepilot/environment", "@codepilot/memory", "@codepilot/skills"])],
  ["@codepilot/toolkernel", new Set(["@codepilot/contracts", "@codepilot/hooks", "@codepilot/permissions", "@codepilot/providers", "@codepilot/sandbox", "@codepilot/telemetry", "@codepilot/workspace"])],
  ["@codepilot/agentkernel", new Set(["@codepilot/contracts", "@codepilot/hooks", "@codepilot/permissions", "@codepilot/toolkernel", "@codepilot/workspace"])],
  ["@codepilot/agentloop", new Set(["@codepilot/agentkernel", "@codepilot/context", "@codepilot/contracts", "@codepilot/hooks", "@codepilot/memory", "@codepilot/permissions", "@codepilot/providers", "@codepilot/system-prompt", "@codepilot/telemetry", "@codepilot/toolkernel", "@codepilot/trust", "@codepilot/workspace"])],
  ["@codepilot/plugins", new Set(["@codepilot/agentkernel", "@codepilot/contracts", "@codepilot/session-store", "@codepilot/toolkernel", "@codepilot/trust"])],
  ["@codepilot/subagent", new Set(["@codepilot/context", "@codepilot/contracts", "@codepilot/gitops", "@codepilot/hooks", "@codepilot/paths", "@codepilot/permissions", "@codepilot/sandbox", "@codepilot/session-store", "@codepilot/telemetry", "@codepilot/workspace"])],
  ["@codepilot/tools", new Set(["@codepilot/agentkernel", "@codepilot/contracts", "@codepilot/hooks", "@codepilot/mcp", "@codepilot/memory", "@codepilot/paths", "@codepilot/permissions", "@codepilot/providers", "@codepilot/sandbox", "@codepilot/session-store", "@codepilot/skills", "@codepilot/toolkernel", "@codepilot/trust", "@codepilot/workspace"])],
  ["@codepilot/core", new Set(["@codepilot/contracts", "@codepilot/paths", "@codepilot/session-store", "@codepilot/trust", "@codepilot/sandbox", "@codepilot/permissions", "@codepilot/providers", "@codepilot/context", "@codepilot/telemetry", "@codepilot/hooks", "@codepilot/workspace", "@codepilot/mcp", "@codepilot/environment", "@codepilot/gitops", "@codepilot/memory", "@codepilot/skills", "@codepilot/system-prompt", "@codepilot/toolkernel", "@codepilot/agentkernel", "@codepilot/agentloop", "@codepilot/tools", "@codepilot/subagent", "@codepilot/plugins"])],
  ["@codepilot/protocol", new Set(["@codepilot/core"])],
  ["@codepilot/sdk", new Set(["@codepilot/core", "@codepilot/protocol"])],
  ["@codepilot/evals", new Set(["@codepilot/core"])],
  ["@codepilot/ui-kit", new Set(["@codepilot/contracts"])],
]);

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

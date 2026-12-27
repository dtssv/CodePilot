#!/usr/bin/env node
// Test hygiene gate: running the suites must not leave runtime artifacts
// inside package directories. Coverage and build outputs are excluded here
// because they are explicit tool outputs, not test state.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const SKIP = new Set(["node_modules", "dist", "dist-embed", "coverage", ".git", "build", ".gradle", "vsix", "resources"]);
const ARTIFACT = /^(?:\.eval|[0-9a-f]{16}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export function scanPackageOutputs(scanRoot) {
  const failures = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (SKIP.has(entry)) continue;
      const full = join(dir, entry);
      if (!statSync(full).isDirectory()) continue;
      const rel = relative(scanRoot, full).split("\\").join("/");
      if (ARTIFACT.test(entry) && /^(packages|apps)\//.test(rel)) failures.push(rel);
      walk(full);
    }
  };
  for (const top of ["packages", "apps"]) {
    const dir = join(scanRoot, top);
    if (existsSync(dir)) walk(dir);
  }
  return failures;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  {
    const fixture = mkdtempSync(join(tmpdir(), "no-package-output-selftest-"));
    try {
      const artifactDir = join(fixture, "packages", "fake", ".eval");
      mkdirSync(artifactDir, { recursive: true });
      writeFileSync(join(artifactDir, "meta.json"), "{}");
      const hits = scanPackageOutputs(fixture);
      if (!hits.includes("packages/fake/.eval")) {
        console.error("[self-test] scanner did not fire on an artifact directory");
        process.exit(1);
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }
  const failures = scanPackageOutputs(root);
  if (failures.length > 0) {
    console.error(`test artifact gate violated: remove test output directories from package trees:\n  - ${failures.join("\n  - ")}`);
    process.exit(1);
  }
  console.log("test artifact gate: clean");
}

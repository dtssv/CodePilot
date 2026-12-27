#!/usr/bin/env node
// File-naming gate: hand-written source files use one convention per tree.
// Packages keep lower-camel module names; app UI keeps lower-camel modules and
// PascalCase React component files. Generated code and declaration files are
// excluded because their names are produced by tooling.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "generated") continue;
      yield* walk(full);
    } else if ((entry.endsWith(".ts") || entry.endsWith(".tsx")) && !entry.endsWith(".d.ts")) {
      yield full;
    }
  }
}

export function scanNaming(roots, scanRoot) {
  const failures = [];
  for (const { dir, tree } of roots) {
    if (!existsSync(dir)) continue;
    for (const file of walk(dir)) {
      const name = file.split(/[\\/]/).pop() ?? "";
      if (name.includes(".generated.")) continue;
      const ok =
        /^[a-z][a-zA-Z0-9]*\.tsx?$/.test(name) ||
        (tree === "apps" && /^[A-Z][a-zA-Z0-9]*\.tsx$/.test(name));
      if (!ok) failures.push(relative(scanRoot, file).split("\\").join("/"));
    }
  }
  return failures;
}

function rootsUnder(base) {
  const roots = [];
  for (const tree of ["packages", "apps"]) {
    const topDir = join(base, tree);
    if (!existsSync(topDir)) continue;
    for (const pkg of readdirSync(topDir)) {
      const src = join(topDir, pkg, "src");
      if (existsSync(src) && statSync(src).isDirectory()) roots.push({ dir: src, tree });
    }
  }
  return roots;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // Fixture self-test: kebab/snake names fire, camel and app PascalCase controls stay clean.
  {
    const fixture = mkdtempSync(join(tmpdir(), "file-naming-gate-selftest-"));
    try {
      const pkgDir = join(fixture, "packages", "fake", "src");
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(join(pkgDir, "bad-name.ts"), "export {};\n");
      writeFileSync(join(pkgDir, "bad_name.ts"), "export {};\n");
      writeFileSync(join(pkgDir, "goodName.ts"), "export {};\n");
      writeFileSync(join(pkgDir, "goodName.generated.ts"), "export {};\n");
      const appDir = join(fixture, "apps", "fake", "src");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, "GoodComponent.tsx"), "export {};\n");
      writeFileSync(join(appDir, "bad-component.tsx"), "export {};\n");
      const failures = scanNaming(
        [
          { dir: pkgDir, tree: "packages" },
          { dir: appDir, tree: "apps" },
        ],
        fixture,
      );
      for (const expected of ["packages/fake/src/bad-name.ts", "packages/fake/src/bad_name.ts", "apps/fake/src/bad-component.tsx"]) {
        if (!failures.includes(expected)) {
          console.error(`[self-test] naming scanner missed ${expected}`);
          process.exit(1);
        }
      }
      for (const expected of ["packages/fake/src/goodName.ts", "packages/fake/src/goodName.generated.ts", "apps/fake/src/GoodComponent.tsx"]) {
        if (failures.includes(expected)) {
          console.error(`[self-test] naming scanner fired on ${expected}`);
          process.exit(1);
        }
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }

  const failures = scanNaming(rootsUnder(root), root);
  if (failures.length > 0) {
    console.error(`file-naming gate violations (use lowerCamelCase; PascalCase only for app .tsx components):\n  - ${failures.join("\n  - ")}`);
    process.exit(1);
  }
  console.log("file-naming gate: clean");
}

#!/usr/bin/env node
// Source-plane gate: workspace tests are source-plane tests. Any export that
// points at dist must also expose the TypeScript source through the `source`
// condition, and every vitest suite must opt into that condition explicitly.
// Otherwise a test can silently exercise stale build artifacts while the file
// it names in a failure is the newer source file.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const CONDITION_KEYS = new Set(["source", "types", "import", "require", "default", "node", "browser"]);

function isConditionalExport(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).some((key) => CONDITION_KEYS.has(key));
}

function* exportEntries(exportsField) {
  if (!exportsField || typeof exportsField !== "object") return;
  for (const [subpath, value] of Object.entries(exportsField)) {
    if (typeof value === "string") continue;
    if (isConditionalExport(value)) {
      yield [subpath, value];
      continue;
    }
    if (value && typeof value === "object") {
      for (const [nested, nestedValue] of Object.entries(value)) {
        if (isConditionalExport(nestedValue)) yield [`${subpath} (${nested})`, nestedValue];
      }
    }
  }
}

function vitestConfigPath(packageRoot) {
  for (const name of ["vitest.config.mjs", "vitest.config.ts", "vitest.config.js"]) {
    const candidate = join(packageRoot, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function configUsesSourcePlane(configText) {
  if (/vitest-leaf\.config\.mjs/.test(configText)) return true;
  const sourceConditions = configText.match(/conditions\s*:\s*\[\s*["']source["']\s*\]/g) ?? [];
  const inlinesWorkspace = /inline\s*:\s*\[\s*\/?@codepilot\//.test(configText);
  return sourceConditions.length >= 2 && inlinesWorkspace;
}

export function inspectSourcePlane(treeRoot) {
  const failures = [];
  for (const area of ["packages", "apps"]) {
    const areaRoot = join(treeRoot, area);
    if (!existsSync(areaRoot)) continue;
    for (const entry of readdirSync(areaRoot)) {
      const packageRoot = join(areaRoot, entry);
      const packageJsonPath = join(packageRoot, "package.json");
      if (!existsSync(packageJsonPath)) continue;
      const relPkg = relative(treeRoot, packageRoot);
      const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"));

      for (const [subpath, conditional] of exportEntries(pkg.exports)) {
        const artifact = conditional.import ?? conditional.default;
        if (typeof artifact !== "string" || !artifact.startsWith("./dist/")) continue;
        if (typeof conditional.source !== "string") {
          failures.push(`${relPkg}: export ${subpath} resolves to ${artifact} without a source condition`);
          continue;
        }
        if (!existsSync(join(packageRoot, conditional.source))) {
          failures.push(`${relPkg}: export ${subpath} source ${conditional.source} does not exist`);
        }
      }

      const testScript = pkg.scripts?.test ?? "";
      if (!existsSync(join(packageRoot, "src")) || !testScript.includes("vitest")) continue;
      const config = vitestConfigPath(packageRoot);
      if (!config) {
        failures.push(`${relPkg}: has a vitest test script but no vitest config`);
        continue;
      }
      if (!configUsesSourcePlane(readFileSync(config, "utf8"))) {
        failures.push(`${relPkg}: vitest config does not enforce the workspace source plane`);
      }
    }
  }
  return failures;
}

function writePackage(rootDir, name, { exportsField, configText }) {
  const packageRoot = join(rootDir, "packages", name);
  mkdirSync(join(packageRoot, "src"), { recursive: true });
  writeFileSync(join(packageRoot, "src", "index.ts"), "export {};\n");
  writeFileSync(packageJsonJoin(packageRoot), JSON.stringify({
    name,
    exports: exportsField,
    scripts: { test: "vitest run" },
  }));
  if (configText !== undefined) writeFileSync(join(packageRoot, "vitest.config.mjs"), configText);
}
function packageJsonJoin(packageRoot) {
  return join(packageRoot, "package.json");
}

function selfTest() {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "source-plane-gate-"));
  try {
    writePackage(fixtureRoot, "good", {
      exportsField: { ".": { source: "./src/index.ts", types: "./dist/index.d.ts", import: "./dist/index.js" } },
      configText: 'export { default } from "../../scripts/vitest-leaf.config.mjs";\n',
    });
    writePackage(fixtureRoot, "missing-source", {
      exportsField: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
      configText: 'export { default } from "../../scripts/vitest-leaf.config.mjs";\n',
    });
    writePackage(fixtureRoot, "missing-config", {
      exportsField: { ".": { source: "./src/index.ts", types: "./dist/index.d.ts", import: "./dist/index.js" } },
    });
    writePackage(fixtureRoot, "artifact-config", {
      exportsField: { ".": { source: "./src/index.ts", types: "./dist/index.d.ts", import: "./dist/index.js" } },
      configText: 'export default { test: {} };\n',
    });
    const failures = inspectSourcePlane(fixtureRoot);
    const required = [
      "missing-source",
      "missing-config",
      "artifact-config",
    ];
    const errors = [];
    for (const marker of required) {
      if (!failures.some((failure) => failure.includes(marker))) {
        errors.push(`fixture ${marker} did not fail`);
      }
    }
    if (failures.some((failure) => failure.includes("packages/good"))) {
      errors.push("clean fixture package produced a source-plane failure");
    }
    return errors;
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

const failures = [...selfTest(), ...inspectSourcePlane(root)];
if (failures.length > 0) {
  console.error(`source-plane gate: ${failures.length} violation(s)`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log("source-plane gate: clean");

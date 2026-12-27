#!/usr/bin/env node
// Release pipeline consistency gate: the SDK tarball directory emitted by
// scripts/package/sdk.mjs must match the release workflow's collection path,
// and both collection and npm publish must fail loudly when no tarball exists
// instead of gluing an empty artifact into the release.

import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { sdkPackDir } from "./package/sdk.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const failures = [];

const defaultDir = sdkPackDir({});
const defaultRel = relative(root, defaultDir).split(sep).join("/");
if (defaultRel !== "dist/release/sdk") {
  failures.push(`SDK package dir drifted: expected dist/release/sdk, got ${defaultRel}`);
}

const overridden = sdkPackDir({ CODEPILOT_SDK_PACK_DIR: join(root, "custom", "sdk-out") });
if (overridden !== join(root, "custom", "sdk-out")) {
  failures.push(`CODEPILOT_SDK_PACK_DIR override not honored: ${overridden}`);
}

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
if (!String(pkg.scripts?.["package:npm"] ?? "").includes("scripts/package/sdk.mjs")) {
  failures.push("root package:npm does not invoke scripts/package/sdk.mjs");
}

const releaseYml = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
if (releaseYml.includes("find packages/sdk")) {
  failures.push("release.yml still collects SDK tarballs from packages/sdk (stale path)");
}
const collectStart = releaseYml.indexOf("name: Collect npm tarballs");
if (collectStart < 0) {
  failures.push("release.yml is missing the npm tarball collection step");
} else {
  const collectEnd = releaseYml.indexOf("\n      - name:", collectStart + 1);
  const collectStep = releaseYml.slice(collectStart, collectEnd < 0 ? undefined : collectEnd);
  if (!collectStep.includes(defaultRel)) {
    failures.push(`release.yml npm tarball collection does not reference ${defaultRel}`);
  }
  if (!/test -n|\[ \$\{#.*\[@\]\} -eq 0 \]/.test(collectStep) || !/exit 1/.test(collectStep)) {
    failures.push("release.yml npm tarball collection must fail when the tarball list is empty");
  }
}
const packStep = releaseYml.slice(
  releaseYml.indexOf("name: Pack SDK tarball"),
  releaseYml.indexOf("name: Collect npm tarballs"),
);
if (!packStep.includes("pnpm package:npm")) {
  failures.push("release.yml pack step does not run pnpm package:npm");
}
if (packStep.includes("packages/sdk")) {
  failures.push("release.yml pack step still mentions packages/sdk");
}

const publishStart = releaseYml.indexOf("name: Publish each tarball");
if (publishStart < 0) {
  failures.push("release.yml is missing the publish step");
} else {
  const publishEnd = releaseYml.indexOf("\n  # ---", publishStart);
  const publishStep = releaseYml.slice(publishStart, publishEnd < 0 ? undefined : publishEnd);
  if (!/nullglob|\[\[?\s*!?\s*-e|\[ -f/.test(publishStep) || !/no .*tarball/i.test(publishStep)) {
    failures.push("release.yml publish step must fail on an empty tarball directory");
  }
}

if (failures.length > 0) {
  console.error(`release packaging gate violated:\n  - ${failures.join("\n  - ")}`);
  process.exit(1);
}
console.log(`release packaging: clean (SDK tarballs → ${defaultRel})`);

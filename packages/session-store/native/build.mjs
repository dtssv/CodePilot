#!/usr/bin/env node
// Prebuild for the session flock addon. No install script: CI and local builds
// invoke this explicitly and the loader reads the result. `CODEPILOT_FLOCK_TARGET`
// selects a platform-arch pair (e.g. `darwin-x64`), enabling cross-compiles of
// JS targets on the same OS family.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const requested = process.env.CODEPILOT_FLOCK_TARGET || `${process.platform}-${process.arch}`;
const match = /^(darwin|linux|win32)-(x64|arm64)$/.exec(requested);
if (!match) {
  console.error(`session flock prebuild: unsupported target ${requested}`);
  process.exit(1);
}
const targetPlatform = match[1];
const targetArch = match[2];

if (targetPlatform === "win32") {
  if (process.platform !== "win32") {
    console.error(`session flock prebuild: ${requested} must be built on Windows`);
    process.exit(1);
  }
  const result = spawnSync(process.execPath, [join(root, "native", "build-win32.mjs")], {
    stdio: "inherit",
    env: { ...process.env, CODEPILOT_FLOCK_ARCH: targetArch },
  });
  if (result.error) {
    console.error(`Windows prebuild failed to start: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
  process.exit(0);
}

if (targetPlatform !== process.platform) {
  console.error(`session flock prebuild: ${requested} must be built on ${targetPlatform}`);
  process.exit(1);
}

const outDir = join(root, "prebuilds", `${targetPlatform}-${targetArch}`);
mkdirSync(outDir, { recursive: true });
const out = join(outDir, "session_flock.node");
const sourceHashFile = join(outDir, "session_flock.node.sha256");
const src = join(root, "native", "session_flock.c");
const sourceHash = createHash("sha256").update(readFileSync(src)).digest("hex");

if (existsSync(out) && existsSync(sourceHashFile) && readFileSync(sourceHashFile, "utf8").trim() === sourceHash) {
  console.log(out);
  process.exit(0);
}

const includeCandidates = [
  process.env.NODE_INCLUDE_DIR,
  process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "node-gyp", "Cache", process.versions.node, "include", "node") : undefined,
  process.env.USERPROFILE ? join(process.env.USERPROFILE, "AppData", "Local", "node-gyp", "Cache", process.versions.node, "include", "node") : undefined,
  join(process.env.HOME ?? process.env.USERPROFILE ?? "", ".cache", "node-gyp", process.versions.node, "include", "node"),
  join(dirname(process.execPath), "include", "node"),
  join(dirname(process.execPath), "..", "include", "node"),
  process.env.npm_config_nodedir ? join(process.env.npm_config_nodedir, "include", "node") : undefined,
  "/usr/include/node",
].filter((candidate) => typeof candidate === "string" && candidate.length > 0);
const include = includeCandidates.find((candidate) => existsSync(join(candidate, "node_api.h")));
if (!include) {
  console.error(
    `session flock prebuild failed: node_api.h not found (looked in ${includeCandidates.join(", ")})`,
  );
  process.exit(1);
}

const archFlag = targetArch === "arm64" ? "arm64" : "x86_64";
const args =
  targetPlatform === "darwin"
    ? ["-shared", "-undefined", "dynamic_lookup", "-fPIC", "-O2", "-arch", archFlag, `-I${include}`, src, "-o", out]
    : ["-shared", "-fPIC", "-O2", `-I${include}`, src, "-o", out];

const cc = process.env.CC || "cc";
const result = spawnSync(cc, args, { stdio: "inherit" });
if (result.error) {
  console.error(`session flock prebuild failed to start ${cc}: ${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) process.exit(result.status ?? 1);
writeFileSync(sourceHashFile, `${sourceHash}\n`);
console.log(out);

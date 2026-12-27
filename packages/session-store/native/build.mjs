#!/usr/bin/env node
// Host prebuild for the session flock addon. No install script: CI and
// local builds invoke this explicitly and the loader reads the result.
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
if (process.platform === "win32") {
  const result = spawnSync(process.execPath, [join(root, "native", "build-win32.mjs")], {
    stdio: "inherit",
  });
  if (result.error) {
    console.error(`Windows prebuild failed to start: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
  process.exit(0);
}

const outDir = join(root, "prebuilds", `${process.platform}-${process.arch}`);
mkdirSync(outDir, { recursive: true });
const out = join(outDir, "session_flock.node");
const src = join(root, "native", "session_flock.c");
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

const args =
  process.platform === "darwin"
    ? ["-shared", "-undefined", "dynamic_lookup", "-fPIC", "-O2", `-I${include}`, src, "-o", out]
    : ["-shared", "-fPIC", "-O2", `-I${include}`, src, "-o", out];

const cc = process.env.CC || "cc";
const result = spawnSync(cc, args, { stdio: "inherit" });
if (result.error) {
  console.error(`session flock prebuild failed to start ${cc}: ${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) process.exit(result.status ?? 1);
console.log(out);

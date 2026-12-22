// Bundles the Electron main process (ESM) and preload (CJS: sandboxed
// preloads cannot be modules). Workspace packages stay external and load
// from node_modules at runtime.
//
// Outputs are written by this Node process, not by the esbuild binary.
// Transparent-encryption drivers (TSD and similar) often encrypt files an
// untrusted compiler writes, and the packaged Electron process then reads
// ciphertext. Node is the process that also creates the asar, so a write
// from here stays readable to the packager.

import { build } from "esbuild";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const common = {
  bundle: true,
  platform: "node",
  target: "node22",
  sourcemap: false,
  write: false,
  external: ["electron", "@codepilot/*"],
  logLevel: "info",
};

function writeOutputs(result) {
  for (const file of result.outputFiles) {
    mkdirSync(dirname(file.path), { recursive: true });
    writeFileSync(file.path, file.contents);
  }
}

writeOutputs(
  await build({
    ...common,
    entryPoints: [resolve(root, "src/main.ts")],
    outfile: resolve(root, "dist/main.js"),
    format: "esm",
  }),
);
writeOutputs(
  await build({
    ...common,
    entryPoints: [resolve(root, "src/preload.ts")],
    outfile: resolve(root, "dist/preload.cjs"),
    format: "cjs",
  }),
);

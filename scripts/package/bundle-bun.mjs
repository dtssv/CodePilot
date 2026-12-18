/**
 * Compile a Bun entry (ESM, with top-level await + native addons) into a
 * single self-contained executable via `Bun.build({ compile })`.
 *
 * The TUI cannot use the CLI's esbuild→CJS→pkg path: Ink/yoga use top-level
 * await (no CJS output) and @yao-pkg/pkg can't reliably run an ESM entry from
 * its snapshot FS. Bun handles ESM + TLA + native modules natively.
 *
 * Run with Bun: `bun scripts/package/bundle-bun.mjs <entry> <outfile> <target>`
 *   target is a Bun compile target, e.g. bun-darwin-arm64 / bun-linux-x64 /
 *   bun-windows-x64. Omit to compile for the host.
 */

import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const [entry, outfile, target] = process.argv.slice(2);
if (!entry || !outfile) {
  console.error("usage: bun bundle-bun.mjs <entry> <outfile> [target]");
  process.exit(1);
}

let coreVersion = "0.0.0";
try {
  coreVersion = require("@codepilot/core/package.json").version ?? coreVersion;
} catch {
  /* keep default */
}
const PKG_LITERAL = JSON.stringify({ name: "@codepilot/core", version: coreVersion });

const fixups = {
  name: "codepilot-fixups",
  setup(b) {
    // Ink lazy-imports react-devtools-core only when process.env.DEV==="true".
    // It is a dev-only optional dep; stub it so the shipped binary resolves.
    b.onResolve({ filter: /^react-devtools-core$/ }, () => ({
      path: "react-devtools-core",
      namespace: "cp-stub",
    }));
    b.onLoad({ filter: /.*/, namespace: "cp-stub" }, () => ({
      contents: "export default { connectToDevTools() {} };",
      loader: "js",
    }));
    // @codepilot/core probes its own version via require("…/package.json"),
    // which has no backing file in Bun's virtual FS. Inline it to a literal
    // Inline package.json so the compiled binary can still report its version.
    b.onLoad({ filter: /packages[\\/]core[\\/]dist[\\/].*\.js$/ }, (args) => {
      let code = readFileSync(args.path, "utf8");
      code = code.replace(
        /\brequire\s*\(\s*["'](?:(?:\.\.\/)+package\.json|@codepilot\/core\/package\.json)["']\s*\)/g,
        PKG_LITERAL,
      );
      return { contents: code, loader: "js" };
    });
  },
};

// Build identity for daemon freshness voting: embedded as define constants so
// `codepilot --build-info` (and serve.json) can advertise when this binary was
// packaged. The packaging driver (cli.mjs) passes one timestamp for the whole
// run via env so multi-target builds share an identity; standalone invocation
// falls back to now + the working tree sha.
const buildTime = process.env.CODEPILOT_BUILD_TIME || String(Date.now());
let buildSha = process.env.CODEPILOT_BUILD_SHA || "";
if (!buildSha) {
  const probe = spawnSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" });
  if (probe.status === 0) buildSha = probe.stdout.trim();
}

const compile = target ? { target, outfile } : { outfile };
const result = await Bun.build({
  entrypoints: [entry],
  compile,
  plugins: [fixups],
  define: {
    "process.env.DEV": '"false"',
    __CODEPILOT_BUILD_TIME__: buildTime,
    __CODEPILOT_BUILD_SHA__: JSON.stringify(buildSha),
  },
});

if (!result.success) {
  for (const l of result.logs) console.error(l.message ?? l);
  process.exit(1);
}
console.error(`[package] bun compiled ${entry} → ${outfile}${target ? ` (${target})` : ""}`);

#!/usr/bin/env node
/**
 * Package the Electron desktop app with electron-builder.
 * Targets: win nsis, mac dmg, linux AppImage (per PACKAGE_TARGETS / --all).
 * macOS builds may only succeed on a Mac host.
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  RELEASE_ROOT,
  REPO_ROOT,
  copyTree,
  ensureDir,
  fail,
  listFiles,
  log,
  pnpm,
  resolveTargets,
  run,
} from "./_util.mjs";
import { stageProductionNodeModules } from "./desktopDeps.mjs";
import { buildWindowsJobObjectHelper, goToolchainAvailable } from "./jobobject.mjs";
import { sealPackedApp } from "./asar-pack.mjs";

const appDir = join(REPO_ROOT, "apps", "desktop");
const outDir = join(RELEASE_ROOT, "desktop");
/** The deploy tree has no .bin shims, so invoke the builder CLI directly. */
const builderCli = join(appDir, "node_modules", "electron-builder", "cli.js");
// The deploy tree carries only runtime packages, so electron-builder cannot
// read the devDependency electron package there; pin the installed version.
const electronVersion = JSON.parse(
  readFileSync(join(appDir, "node_modules", "electron", "package.json"), "utf8"),
).version;

function builderArgsForFamily(family) {
  // Directory output only. The installer is built after the asar is rewritten
  // from plaintext reads, so the distributable does not embed a bad archive.
  const common = ["--dir", `-c.electronVersion=${electronVersion}`];
  if (family === "win") return [...common, "--win", "--x64", "--arm64"];
  if (family === "mac") return [...common, "--mac", "--x64", "--arm64"];
  return [...common, "--linux", "--x64", "--arm64"];
}

function unpackedApps(family) {
  if (!existsSync(outDir)) return [];
  const apps = [];
  for (const name of readdirSync(outDir)) {
    const root = join(outDir, name);
    if (family === "win" && name.startsWith("win") && name.endsWith("-unpacked")) {
      const arch = name.includes("arm64") ? "arm64" : "x64";
      apps.push({
        arch,
        root,
        resources: join(root, "resources"),
        executable: join(root, "CodePilot Agent.exe"),
      });
    } else if (family === "linux" && name.startsWith("linux") && name.endsWith("-unpacked")) {
      const arch = name.includes("arm64") ? "arm64" : "x64";
      apps.push({
        arch,
        root,
        resources: join(root, "resources"),
        executable: join(root, "codepilot-agent"),
      });
    } else if (family === "mac" && name.startsWith("mac")) {
      const arch = name.includes("arm64") ? "arm64" : "x64";
      const bundle = join(root, "CodePilot Agent.app");
      if (!existsSync(bundle)) continue;
      apps.push({
        arch,
        root: bundle,
        resources: join(bundle, "Contents", "Resources"),
        executable: join(bundle, "Contents", "MacOS", "CodePilot Agent"),
      });
    }
  }
  return apps;
}

function installerArgs(family, app) {
  const prepackaged = [
    "--prepackaged",
    app.root,
    "--publish",
    "never",
    `-c.directories.output=${outDir}`,
    `-c.artifactName=CodePilot-Agent-Setup-\${version}-\${arch}.\${ext}`,
    `-c.electronVersion=${electronVersion}`,
  ];
  if (family === "win") return [...prepackaged, "--win", "nsis", `--${app.arch}`];
  if (family === "mac") return [...prepackaged, "--mac", "dmg", `--${app.arch}`];
  return [...prepackaged, "--linux", "AppImage", `--${app.arch}`];
}

/** Ask the packaged Electron binary to read the asar the same way the app will. */
function probePackedApp(app, probe) {
  if (!existsSync(app.executable)) fail(`packed executable missing: ${app.executable}`);
  const hostArch = process.arch === "arm64" ? "arm64" : "x64";
  if (app.arch !== hostArch) {
    log(`skip launch probe for ${app.arch} on ${hostArch}`);
    return;
  }
  writeFileSync(
    probe,
    `const fs = require("fs");
const path = require("path");
const resources = process.argv[2];
const pkg = JSON.parse(fs.readFileSync(path.join(resources, "app.asar", "package.json"), "utf8"));
const main = fs.readFileSync(path.join(resources, "app.asar", pkg.main));
const text = main.toString("utf8");
if (text.startsWith("%TSD-Header") || text.includes("\\u0000")) {
  console.error("main payload is not source");
  process.exit(2);
}
if (!pkg.main || main.length < 20) {
  console.error("main payload is empty");
  process.exit(3);
}
for (const rel of ["node_modules/zod-to-json-schema/package.json", "node_modules/@codepilot/session-store/package.json"]) {
  JSON.parse(fs.readFileSync(path.join(resources, "app.asar", rel), "utf8"));
}
console.log("asar-ok", pkg.main, main.length);
`,
  );
  const result = spawnSync(app.executable, [probe, app.resources], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0 || !String(result.stdout).includes("asar-ok")) {
    fail(
      `packed Electron could not read app.asar (${result.status}): ${result.stderr || result.stdout || result.error || ""}`,
    );
  }
  log(String(result.stdout).trim());
}

async function main() {
  ensureDir(outDir);
  const deployDir = join(RELEASE_ROOT, "desktop-app");
  const probe = join(outDir, "probe-asar.cjs");
  const cleanup = () => {
    rmSync(deployDir, { recursive: true, force: true });
    rmSync(probe, { force: true });
  };
  // fail() exits the process, which skips finally. The exit hook still
  // removes the deploy tree and probe script after a failed pack.
  process.on("exit", cleanup);
  try {
    await packageDesktop(deployDir, probe);
  } finally {
    cleanup();
  }
}

async function packageDesktop(deployDir, probe) {
  // Build the workspace deps whose dist/ is bundled into the app BEFORE web/
  // desktop. Omitting these shipped stale core/protocol dist (e.g. a daemon
  // missing newly-added RPCs), so the packaged app silently lacked features
  // whose source had changed. Build the whole dependency chain here.
  // The trailing ... pulls each package's internal dependency closure in
  // topological order — plain --filter builds the package alone, which leaves
  // leaf dists missing in a clean checkout.
  pnpm(["--filter", "@codepilot/core...", "build"]);
  pnpm(["--filter", "@codepilot/protocol...", "build"]);
  pnpm(["--filter", "@codepilot/web...", "build"]);
  pnpm(["--filter", "@codepilot/desktop...", "build"]);

  const webDist = join(REPO_ROOT, "apps", "web", "dist");
  if (!existsSync(join(webDist, "index.html"))) fail("web dist missing");
 // Stage web into desktop resources expected by main.ts findWebRoot.
  // This dir is a build artifact and `cpSync` is additive: without clearing it
  // first, every rebuild leaves the previous hashed bundles behind. That grew
  // it to 77 stale `index-*.js` + 127 `.map` (564 MB) inside a 1 GB app.
  const staged = join(appDir, "resources", "web");
  rmSync(staged, { recursive: true, force: true });
  copyTree(webDist, staged);

  // pnpm workspace links realpath outside apps/desktop. Packing those paths
  // into an asar makes electron-builder reject them ("must be under
  // apps/desktop"). Deploy a real directory tree first so every packed file
  // lives under the app directory. The asar itself is what keeps an
  // untrusted Electron process from opening loose .js files.
  rmSync(deployDir, { recursive: true, force: true });
  ensureDir(deployDir);
  copyTree(join(appDir, "dist"), join(deployDir, "dist"));
  copyTree(staged, join(deployDir, "resources", "web"));
  copyFileSync(join(appDir, "package.json"), join(deployDir, "package.json"));
  // electron-builder resolves directories.buildResources ("build") relative to
  // the project dir, which is the deploy tree; without the icon there it falls
  // back to the stock Electron icon.
  if (existsSync(join(appDir, "build"))) {
    copyTree(join(appDir, "build"), join(deployDir, "build"));
  }
  // Stage only the runtime dependency closure as flat real files. Copying the
  // pnpm workspace links literally nests node_modules trees past MAX_PATH,
  // which breaks the NSIS uninstaller on the next upgrade.
  const stagedDeps = stageProductionNodeModules(appDir, deployDir);
  log(
    `staged ${stagedDeps.packages} runtime packages (${stagedDeps.files} files, ${stagedDeps.bytes} bytes)`,
  );

 // Trim local build residue from the workspace deps electron-builder will
 // collect (coverage reports, packed .tgz, tsbuildinfo). These are not in
 // each package's npm `files` allowlist but still sit on disk under pnpm.
  for (const pkg of ["core", "protocol"]) {
    const base = join(REPO_ROOT, "packages", pkg);
    for (const junk of ["coverage"]) {
      rmSync(join(base, junk), { recursive: true, force: true });
    }
    for (const f of listFiles(base, (_p, name) => name.endsWith(".tgz") || name.endsWith(".tsbuildinfo"))) {
      rmSync(f, { force: true });
    }
  }

  const families = [...new Set(resolveTargets().map((t) => t.family))];
  const MAX_ATTEMPTS = 3;
  for (const family of families) {
    const args = [
      ...builderArgsForFamily(family),
      "--publish",
      "never",
      "-c.asar=false",
      `-c.directories.output=${outDir}`,
    ];
 // Run inside the deployed app directory so packed paths stay under that tree.
 // Per-arch targets come from the `build.<platform>.target[].arch` config.
 // electron-builder downloads ~100 MB electron binaries via app-builder-bin,
 // which has no retry; a transient 504/502 aborts the whole packaging run.
 // Retry the full command — successful artifacts are idempotent.
    let code = 0;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      code = run("node", [builderCli, ...args], { allowFail: true, cwd: deployDir });
      if (code === 0) break;
      if (attempt < MAX_ATTEMPTS) log(`desktop ${family} attempt ${attempt} failed (exit ${code}); retrying…`);
    }
    if (code !== 0) {
      fail(`desktop ${family} failed (exit ${code}) after ${MAX_ATTEMPTS} attempts. See electron-builder log above.`);
    }
    const platform = family === "win" ? "win32" : family === "mac" ? "darwin" : "linux";
    const apps = unpackedApps(family);
    if (apps.length === 0) fail(`desktop ${family} produced no unpacked app`);
    const winHelpers = new Map();
    for (const app of apps) {
      const packed = await sealPackedApp(app.resources, app.executable, platform);
      log(`sealed ${app.arch} asar (${packed.files} files, ${packed.bytes} bytes)`);
      if (family === "win" || family === "linux" || process.platform === "darwin") {
        probePackedApp(app, probe);
      }
      if (family === "win") {
        // Ship the native sandbox helper beside the executable so a
        // Desktop-only install gets win32-acl without a separate CLI install.
        let helper = winHelpers.get(app.arch);
        if (helper === undefined) {
          if (goToolchainAvailable()) {
            const helperOut = join(deployDir, `codepilot-jobobject-win-${app.arch}.exe`);
            try {
              helper = buildWindowsJobObjectHelper(app.arch, helperOut);
            } catch (err) {
              fail(err instanceof Error ? err.message : String(err));
              helper = null;
            }
          } else {
            log(
              `WARNING: Go toolchain not found — Windows desktop ${app.arch} installer will not bundle ` +
                "codepilot-jobobject.exe; native win32-acl sandbox will be unavailable",
            );
            helper = null;
          }
          winHelpers.set(app.arch, helper);
        }
        if (helper) copyFileSync(helper, join(app.root, "codepilot-jobobject.exe"));
      }
      const installer = installerArgs(family, app);
      let installerCode = 0;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        installerCode = run("node", [builderCli, ...installer], { allowFail: true, cwd: deployDir });
        if (installerCode === 0) break;
        if (attempt < MAX_ATTEMPTS) {
          log(`desktop ${family} ${app.arch} installer attempt ${attempt} failed (exit ${installerCode}); retrying…`);
        }
      }
      if (installerCode !== 0) {
        fail(`desktop ${family} ${app.arch} installer failed (exit ${installerCode}) after ${MAX_ATTEMPTS} attempts.`);
      }
    }
  }
  // electron-builder signs the mac bundles, but the seal can end up stale by
  // the time both arch slices + the DMG step are done (macOS then refuses to
  // launch with securityd error -67062). Release builds must carry a real
  // Developer ID signature; local builds without credentials may fall back to
  // an ad-hoc signature so the app still verifies on the build host.
  if (families.includes("mac") && process.platform === "darwin") {
    const { readdirSync } = await import("node:fs");
    const requireSigning =
      process.env.CODEPILOT_REQUIRE_MAC_SIGNING === "1" ||
      Boolean(process.env.GITHUB_ACTIONS) ||
      Boolean(process.env.CSC_LINK);
    const signatureInfo = (bundle) =>
      spawnSync("codesign", ["-dv", "--verbose=4", bundle], { encoding: "utf8" });
    for (const entry of readdirSync(outDir)) {
      if (!entry.startsWith("mac")) continue;
      const dir = join(outDir, entry);
      if (!existsSync(dir)) continue;
      for (const app of readdirSync(dir)) {
        if (!app.endsWith(".app")) continue;
        const bundle = join(dir, app);
        const info = signatureInfo(bundle);
        const desc = `${info.stdout ?? ""}\n${info.stderr ?? ""}`;
        const realIdentity = info.status === 0 && /Authority=Developer ID Application/.test(desc);
        if (realIdentity) {
          const verify = run("codesign", ["--verify", "--deep", "--strict", bundle], { allowFail: true });
          if (verify !== 0) fail(`macOS signature verification failed for ${bundle}`);
          log(`signed ${app} (${entry})`);
          continue;
        }
        if (requireSigning) {
          fail(
            `macOS app ${bundle} is not signed with a Developer ID Application certificate. ` +
              `Configure CSC_LINK/CSC_KEY_PASSWORD (and notarization credentials) before packaging a release.`,
          );
        }
        const rc = run("codesign", ["--force", "--deep", "--sign", "-", bundle], { allowFail: true });
        if (rc !== 0) fail(`adhoc re-sign failed for ${bundle}`);
        log(`re-signed ${app} ad-hoc for local testing (${entry})`);
      }
    }
  }
  log(`Desktop release → ${outDir}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

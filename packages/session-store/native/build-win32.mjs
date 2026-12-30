#!/usr/bin/env node
// Windows prebuild for the session flock addon. Invoked explicitly; no install script.
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "prebuilds", `win32-${process.arch}`);
mkdirSync(outDir, { recursive: true });
const out = join(outDir, "session_flock.node");
const src = join(root, "native", "session_flock.c");
// A host prebuild already present and newer than its source is reusable;
// compiling it again would require cl.exe on machines that only consume it.
if (existsSync(out) && statSync(out).mtimeMs >= statSync(src).mtimeMs) {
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
    `Windows prebuild failed: node_api.h not found (looked in ${includeCandidates.join(", ")})`,
  );
  process.exit(1);
}
const arch = process.arch === "arm64" ? "arm64" : "x64";
const cl = process.env.CC || "cl";
// The addon resolves Node-API symbols from the host process at load time, so
// it links without node.lib (which would statically import node.exe and fail
// inside Electron's packaged runtime).
const clArgs = ["/nologo", "/LD", "/O2", `/I${include}`, src, `/Fe:${out}`];
const work = mkdtempSync(join(tmpdir(), "codepilot-flock-"));

function shellQuote(arg) {
  return /^[\w./:=+-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`;
}

let result;
const probe = spawnSync("where", ["cl"], { encoding: "utf8" });
if (probe.status === 0) {
  result = spawnSync(cl, clArgs, { cwd: work, stdio: "inherit" });
} else {
  const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
  const vswhere = join(programFilesX86, "Microsoft Visual Studio", "Installer", "vswhere.exe");
  let installation = "";
  if (existsSync(vswhere)) {
    const found = spawnSync(
      vswhere,
      [
        "-latest",
        "-products",
        "*",
        "-requires",
        "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
        "-property",
        "installationPath",
      ],
      { encoding: "utf8" },
    );
    if (found.status === 0) {
      installation = (found.stdout ?? "").trim().split(/\r?\n/)[0] ?? "";
    }
  }
  const vcvarsall = installation ? join(installation, "VC", "Auxiliary", "Build", "vcvarsall.bat") : "";
  if (vcvarsall && existsSync(vcvarsall)) {
    const commandLine =
      `call ${shellQuote(vcvarsall)} ${arch} >nul && ` +
      `${shellQuote(cl)} ${clArgs.map(shellQuote).join(" ")}`;
    result = spawnSync("cmd.exe", ["/d", "/s", "/c", commandLine], {
      cwd: work,
      stdio: "inherit",
      windowsVerbatimArguments: true,
    });
  }
}
try {
  rmSync(work, { recursive: true, force: true });
} catch {
  /* cl may still release its cwd on process exit; the temp dir is disposable */
}

if (!result) {
  console.error("Windows prebuild failed: cl.exe not on PATH and Visual Studio C++ build tools not found");
  process.exit(1);
}
if (result.error) {
  console.error(`Windows prebuild failed to start ${cl}: ${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) process.exit(result.status ?? 1);
console.log(out);

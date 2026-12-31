#!/usr/bin/env node
// Windows prebuild for the session flock addon. Invoked explicitly; no install script.
// `CODEPILOT_FLOCK_ARCH` lets an x64 host cross-build the arm64 sidecar (and vice versa).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const targetArch = process.env.CODEPILOT_FLOCK_ARCH || process.arch;
if (targetArch !== "x64" && targetArch !== "arm64") {
  console.error(`Windows prebuild failed: unsupported arch ${targetArch}`);
  process.exit(1);
}
const outDir = join(root, "prebuilds", `win32-${targetArch}`);
mkdirSync(outDir, { recursive: true });
const out = join(outDir, "session_flock.node");
const sourceHashFile = join(outDir, "session_flock.node.sha256");
const src = join(root, "native", "session_flock.c");
const sourceHash = createHash("sha256").update(readFileSync(src)).digest("hex");

function peMachine(path) {
  try {
    const buf = readFileSync(path);
    if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) return null;
    const offset = buf.readUInt32LE(0x3c);
    if (offset + 6 > buf.length) return null;
    if (buf.readUInt32LE(offset) !== 0x00004550) return null;
    return buf.readUInt16LE(offset + 4);
  } catch {
    return null;
  }
}

const expectedMachine = targetArch === "arm64" ? 0xaa64 : 0x8664;
const validPrebuild = () => existsSync(out) && peMachine(out) === expectedMachine;
if (validPrebuild() && existsSync(sourceHashFile) && readFileSync(sourceHashFile, "utf8").trim() === sourceHash) {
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
const strict = process.env.CODEPILOT_FLOCK_STRICT === "1";
if (!include) {
  if (!strict && validPrebuild()) {
    console.error("Windows prebuild: node_api.h unavailable; keeping the existing prebuilt addon.");
    console.log(out);
    process.exit(0);
  }
  console.error(
    `Windows prebuild failed: node_api.h not found (looked in ${includeCandidates.join(", ")})`,
  );
  process.exit(1);
}
const cl = process.env.CC || "cl";
// The addon resolves Node-API symbols from the host process at load time, so
// it links without node.lib (which would statically import node.exe and fail
// inside Electron's packaged runtime).
const clArgs = ["/nologo", "/LD", "/O2", `/I${include}`, src, `/Fe:${out}`];
const work = mkdtempSync(join(tmpdir(), "codepilot-flock-"));

function shellQuote(arg) {
  return /^[\w./:=+-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`;
}

function vcvarsTarget() {
  if (targetArch === process.arch) return targetArch;
  return `${process.arch}_${targetArch}`;
}

const vsTarget = vcvarsTarget();
let result;
const probe = spawnSync("where", ["cl"], { encoding: "utf8" });
if (probe.status === 0 && targetArch === process.arch) {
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
        `Microsoft.VisualStudio.Component.VC.Tools.${vsTarget}`,
        "-property",
        "installationPath",
      ],
      { encoding: "utf8" },
    );
    if (found.status === 0) {
      installation = (found.stdout ?? "").trim().split(/\r?\n/)[0] ?? "";
    }
    if (!installation) {
      const fallback = spawnSync(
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
      if (fallback.status === 0) {
        installation = (fallback.stdout ?? "").trim().split(/\r?\n/)[0] ?? "";
      }
    }
  }
  const vcvarsall = installation ? join(installation, "VC", "Auxiliary", "Build", "vcvarsall.bat") : "";
  if (vcvarsall && existsSync(vcvarsall)) {
    const commandLine =
      `call ${shellQuote(vcvarsall)} ${vsTarget} >nul && ` +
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

if (!result || result.status !== 0) {
  if (!strict && validPrebuild()) {
    console.error(
      `Windows prebuild: ${targetArch} compiler unavailable or failed; keeping the existing prebuilt addon.`,
    );
    console.log(out);
    process.exit(0);
  }
  if (!result) {
    console.error(
      `Windows prebuild failed: ${targetArch} C++ build tools not found (cl.exe on PATH and Visual Studio C++ build tools)`,
    );
  } else if (result.error) {
    console.error(`Windows prebuild failed to start ${cl}: ${result.error.message}`);
  } else {
    console.error(`Windows prebuild failed: cl exited ${result.status}`);
  }
  process.exit(1);
}
writeFileSync(sourceHashFile, `${sourceHash}\n`);
console.log(out);

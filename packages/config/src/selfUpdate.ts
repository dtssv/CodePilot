/**
 * In-place self-update for the npm-prefix install under ~/.codepilot
 * (CODEPILOT_INSTALL_DIR): downloads tarballs and runs `npm install --prefix`
 * over the existing tree; checks at startup + every 24h, skipping unless a prefix install or CODEPILOT_SKIP_UPDATE / `--no-update` / CODEPILOT_NO_UPDATE is set.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { compareVersions, normalizeVersion } from "@codepilot/contracts/versionCompare.js";
import { CORE_VERSION } from "./version.js";

export {
  compareVersions,
  normalizeVersion,
} from "@codepilot/contracts/versionCompare.js";

function nodeRequire(): NodeRequire {
  try {
    const url = import.meta.url;
    if (typeof url === "string" && url.length > 0) {
      return createRequire(url);
    }
  } catch {
    /* fall through — bundled CJS without import.meta shim */
  }
  return createRequire(`${process.cwd()}/`);
}
const require = nodeRequire();

export const DAY_MS = 24 * 60 * 60 * 1000;

const DEFAULT_REPO = "dtssv/CodePilot";
const PACKAGES = ["core", "protocol", "tui"] as const;

interface UpdateCheckResult {
  current: string;
  latest: string;
  available: boolean;
  tag: string;
  installRoot: string | null;
}

/** Structured engine-channel status (distinct from IDE plugin / VSIX updates). */
export interface EngineUpdateInfo {
  channel: "engine";
  current: string;
  latest: string | null;
  available: boolean;
  tag?: string | undefined;
  installRoot: string | null;
  /** True only for npm-prefix installs under ~/.codepilot (or CODEPILOT_INSTALL_DIR). */
  canAutoApply: boolean;
}

interface SelfUpdateOptions {
  /** GitHub owner/repo. */
  repo?: string | undefined;
  /** Override install prefix (default: detect or ~/.codepilot). */
  installRoot?: string | undefined;
  /** Logger (default: stderr). */
  log?: ((msg: string) => void) | undefined;
  /** Injected fetch for tests. */
  fetchImpl?: typeof fetch | undefined;
  /** When true, only report — do not download/install. */
  checkOnly?: boolean | undefined;
  /** Skip network (tests). */
  disabled?: boolean | undefined;
  /** Verify a downloaded artifact's release attestation. Defaults to
   * `gh attestation verify`. Tests inject a stub. */
  verifyAttestation?: ((file: string, repo: string) => void) | undefined;
}

interface SelfUpdateWatcherHandle {
  /** Run an immediate check (same as the daily tick). */
  checkNow: () => Promise<UpdateCheckResult | null>;
  /** Stop the daily timer. */
  stop: () => void;
}

let watcherStarted = false;

function envDisabled(): boolean {
  const v = process.env.CODEPILOT_SKIP_UPDATE ?? process.env.CODEPILOT_NO_UPDATE;
  return v === "1" || v === "true" || v === "yes";
}

function defaultLog(msg: string): void {
  process.stderr.write(`[codepilot] ${msg}\n`);
}

function githubApi(): string {
  return process.env.GITHUB_API ?? "https://api.github.com";
}

function githubDl(): string {
  return process.env.GITHUB_DL ?? "https://github.com";
}

export function currentInstalledVersion(): string {
  try {
    const v = (require("../../package.json") as { version?: string | undefined }).version;
    if (v) return v;
  } catch {
    /* ignore */
  }
  return CORE_VERSION;
}

/**
 * Detect the npm `--prefix` root used by install.sh.
 * Returns null for monorepo / pkg / IDE-bundled layouts (no self-update).
 */
function detectInstallRoot(): string | null {
  if (process.env.CODEPILOT_INSTALL_DIR) {
    return process.env.CODEPILOT_INSTALL_DIR;
  }
  const marker = `${sep}lib${sep}node_modules${sep}@codepilot${sep}`;
  const probes: string[] = [];
  try {
    probes.push(fileURLToPath(import.meta.url));
  } catch {
    /* ignore */
  }
  if (process.argv[1]) probes.push(process.argv[1]);
  try {
    probes.push(require.resolve("@codepilot/core/package.json"));
  } catch {
    /* ignore */
  }

  for (const p of probes) {
    const idx = p.indexOf(marker);
    if (idx >= 0) return p.slice(0, idx);
  }

  const exeDir = dirname(process.execPath);
  if (basename(exeDir) === "bin" && /^codepilot(\.exe)?$/i.test(basename(process.execPath))) {
    return dirname(exeDir);
  }
  const home = join(homedir(), ".codepilot");
  const binary = join(home, "bin", process.platform === "win32" ? "codepilot.exe" : "codepilot");
  if (existsSync(binary)) return home;
  if (existsSync(join(home, "lib", "node_modules", "@codepilot", "core", "package.json"))) {
    return home;
  }
  return null;
}

function installLayout(root: string): "binary" | "npm" {
  const binary = join(root, "bin", process.platform === "win32" ? "codepilot.exe" : "codepilot");
  return existsSync(binary) ? "binary" : "npm";
}

function timeoutSignal(ms: number): AbortSignal | undefined {
  try {
    return typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(ms) : undefined;
  } catch {
    return undefined;
  }
}

const API_TIMEOUT_MS = 20_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;

async function fetchLatestTag(repo: string, fetchImpl: typeof fetch): Promise<{ tag: string; version: string } | null> {
  const url = `${githubApi()}/repos/${repo}/releases/latest`;
  const signal = timeoutSignal(API_TIMEOUT_MS);
  const res = await fetchImpl(url, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "codepilot-self-update",
    },
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) return null;
  const json = (await res.json()) as { tag_name?: string | undefined };
  const tag = json.tag_name?.trim();
  if (!tag) return null;
  return { tag, version: normalizeVersion(tag) };
}

async function downloadFile(url: string, dest: string, fetchImpl: typeof fetch): Promise<void> {
  const signal = timeoutSignal(DOWNLOAD_TIMEOUT_MS);
  const res = await fetchImpl(url, {
    headers: { "User-Agent": "codepilot-self-update" },
    redirect: "follow",
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    throw new Error(`download failed ${res.status}: ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  writeFileSync(dest, buf);
}

/** Parse `shasum` lines: `<hex>  <filename>`. Unknown lines are ignored. */
export function parseSha256Sums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([a-fA-F0-9]{64})\s+\*?(\S+)$/.exec(line.trim());
    if (!m) continue;
    out.set(m[2]!, m[1]!.toLowerCase());
  }
  return out;
}

function defaultVerifyAttestation(file: string, repo: string): void {
  const r = spawnSync("gh", ["attestation", "verify", file, "--repo", repo], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
    killSignal: "SIGKILL",
    windowsHide: true,
  });
  if (r.error) {
    throw new Error(`update signature check failed for ${file}: ${r.error.message}`);
  }
  if (r.status !== 0) {
    const err = (r.stderr || r.stdout || "gh attestation verify failed").trim();
    throw new Error(`update signature check failed for ${file}: ${err.slice(0, 400)}`);
  }
}

function npmInstallPrefix(prefix: string, tarballs: string[]): void {
  const args = ["install", "-g", "--prefix", prefix, ...tarballs];
  const r = spawnSync("npm", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 300_000,
    killSignal: "SIGKILL",
  });
  if (r.error) {
    throw new Error(`npm install failed: ${r.error.message}`);
  }
  if (r.status !== 0) {
    const err = (r.stderr || r.stdout || "").trim();
    throw new Error(`npm install failed (exit ${r.status}): ${err.slice(0, 500)}`);
  }
}

function releaseTarget(): { suffix: string; assetName: string; installedName: string } {
  const family = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const suffix = `${family}-${arch}`;
  return {
    suffix,
    assetName: family === "win" ? `codepilot-${suffix}.exe` : `codepilot-${suffix}`,
    installedName: family === "win" ? "codepilot.exe" : "codepilot",
  };
}

/** Move a staged file into place, with a deferred swap for running Windows
 * executables (an open image cannot be replaced until the process exits). */
function installStagedFile(staged: string, dest: string, deferred: string[]): void {
  mkdirSync(dirname(dest), { recursive: true });
  const sibling = `${dest}.new-${process.pid}`;
  copyFileSync(staged, sibling);
  if (process.platform !== "win32") {
    try {
      chmodSync(sibling, 0o755);
    } catch {
      /* best effort */
    }
    renameSync(sibling, dest);
    return;
  }
  try {
    const old = `${dest}.old-${process.pid}`;
    if (existsSync(dest)) renameSync(dest, old);
    try {
      renameSync(sibling, dest);
    } catch (err) {
      if (existsSync(old) && !existsSync(dest)) renameSync(old, dest);
      throw err;
    }
    rmSync(old, { force: true });
  } catch {
    deferred.push(sibling);
  }
}

function scheduleWindowsReplacement(dest: string, staged: string[]): void {
  if (staged.length === 0) return;
  const dir = dirname(dest);
  const script = join(dir, `.codepilot-update-${process.pid}.cmd`);
  const lines = ["@echo off", "setlocal"];
  for (const file of staged) {
    const target = basename(file).startsWith(basename(dest)) ? dest : join(dir, basename(file).replace(/\.new-\d+$/, ""));
    lines.push(
      `for /L %%i in (1,1,120) do (`,
      `  move /Y "${file}" "${target}" >nul 2>nul && goto :moved_${lines.length}`,
      `  timeout /t 1 /nobreak >nul`,
      `)`,
      `:moved_${lines.length}`,
    );
  }
  lines.push(`del /Q "%~f0" >nul 2>nul`);
  try {
    writeFileSync(script, `${lines.join("\r\n")}\r\n`);
    const child = spawn("cmd.exe", ["/d", "/s", "/c", `"${script}"`], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    child.unref();
  } catch {
    /* next launch can still be replaced manually */
  }
}

async function applyBinaryUpdate(
  installRoot: string,
  tag: string,
  repo: string,
  tmp: string,
  sums: Map<string, string>,
  opts: SelfUpdateOptions,
  log: (msg: string) => void,
): Promise<void> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const target = releaseTarget();
  const binDir = join(installRoot, "bin");
  const dest = join(binDir, target.installedName);
  if (!sums.has(target.assetName)) {
    throw new Error(`SHA256SUMS.txt has no entry for ${target.assetName}`);
  }
  const downloads: Array<{ file: string; name: string; dest: string }> = [{ file: join(tmp, target.assetName), name: target.assetName, dest }];
  const flockName = `codepilot-${target.suffix}-session_flock.node`;
  if (sums.has(flockName)) {
    downloads.push({ file: join(tmp, flockName), name: flockName, dest: join(binDir, "session_flock.node") });
  }
  if (target.suffix.startsWith("win-")) {
    const helperName = `codepilot-jobobject-${target.suffix}.exe`;
    if (sums.has(helperName)) {
      downloads.push({ file: join(tmp, helperName), name: helperName, dest: join(binDir, "codepilot-jobobject.exe") });
    }
  }
  const verify = opts.verifyAttestation ?? defaultVerifyAttestation;
  for (const item of downloads) {
    log(`↓ ${item.name}`);
    await downloadFile(`${githubDl()}/${repo}/releases/download/${tag}/${item.name}`, item.file, fetchImpl);
    const expected = sums.get(item.name);
    const actual = createHash("sha256").update(readFileSync(item.file)).digest("hex");
    if (actual !== expected) throw new Error(`checksum mismatch for ${item.name}`);
    verify(item.file, repo);
  }
  const deferred: string[] = [];
  for (const item of downloads) installStagedFile(item.file, item.dest, deferred);
  if (deferred.length > 0) {
    // The helper/sidecar still needs its final name; the executable's staged
    // sibling encodes its own destination only for the main binary, so stage
    // the others beside their own destinations with a suffix that maps back.
    scheduleWindowsReplacement(dest, deferred);
    log("Update staged; it will replace the binary after this process exits.");
  }
}

function statePath(installRoot: string): string {
  return join(installRoot, "update-state.json");
}

function writeUpdateState(installRoot: string, patch: Record<string, unknown>): void {
  try {
    mkdirSync(installRoot, { recursive: true });
    const path = statePath(installRoot);
    let prev: Record<string, unknown> = {};
    try {
      prev = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    } catch {
      /* ignore */
    }
    writeFileSync(path, `${JSON.stringify({ ...prev, ...patch }, null, 2)}\n`);
  } catch {
    /* ignore */
  }
}

/**
 * Check GitHub for a newer **engine** release.
 * Works without an install root (reports versions / availability; `canAutoApply` false).
 * Does not install. Distinct from IDE plugin / VSIX updates.
 */
export async function checkEngineUpdate(opts: SelfUpdateOptions = {}): Promise<EngineUpdateInfo | null> {
  if (opts.disabled || envDisabled()) return null;

  // Explicit `installRoot: ""` / undefined-in-object means "no prefix" (report-only).
  const installRoot = opts.installRoot !== undefined ? opts.installRoot || null : detectInstallRoot();
  const current = currentInstalledVersion();
  const repo = opts.repo ?? process.env.CODEPILOT_REPO ?? DEFAULT_REPO;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const latest = await fetchLatestTag(repo, fetchImpl);
  if (!latest) {
    return {
      channel: "engine",
      current,
      latest: null,
      available: false,
      installRoot,
      canAutoApply: !!installRoot,
    };
  }

  const tag = latest.tag.startsWith("v") ? latest.tag : `v${latest.version}`;
  return {
    channel: "engine",
    current,
    latest: latest.version,
    tag,
    available: compareVersions(latest.version, current) > 0,
    installRoot,
    canAutoApply: !!installRoot,
  };
}

/**
 * Check GitHub for a newer release when a prefix install exists. Does not install.
 * Prefer {@link checkEngineUpdate} when you need status without an install root.
 */
export async function checkForUpdate(opts: SelfUpdateOptions = {}): Promise<UpdateCheckResult | null> {
  const info = await checkEngineUpdate(opts);
  if (!info || !info.installRoot || !info.latest || !info.tag) return null;
  return {
    current: info.current,
    latest: info.latest,
    tag: info.tag,
    available: info.available,
    installRoot: info.installRoot,
  };
}

/**
 * Download the release for this installation layout: the unified binary
 * sidecars for installer layouts, or legacy npm tarballs when present.
 * Returns the installed version string.
 */
export async function applyUpdate(check: UpdateCheckResult, opts: SelfUpdateOptions = {}): Promise<string> {
  if (!check.installRoot) throw new Error("no install root");
  if (!check.available) return check.current;

  const log = opts.log ?? defaultLog;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const repo = opts.repo ?? process.env.CODEPILOT_REPO ?? DEFAULT_REPO;
  const ver = check.latest;
  const tag = check.tag;
  const tmp = mkdtempSync(join(tmpdir(), "codepilot-update-"));
  try {
    log(`Updating ${check.current} → ${ver} (in-place, prefix=${check.installRoot})`);
    const sumsUrl = `${githubDl()}/${repo}/releases/download/${tag}/SHA256SUMS.txt`;
    log(`↓ SHA256SUMS.txt`);
    const sumsPath = join(tmp, "SHA256SUMS.txt");
    await downloadFile(sumsUrl, sumsPath, fetchImpl);
    const sums = parseSha256Sums(readFileSync(sumsPath, "utf8"));
    if (installLayout(check.installRoot) === "binary") {
      await applyBinaryUpdate(check.installRoot, tag, repo, tmp, sums, opts, log);
    } else {
      const legacyNames = PACKAGES.map((name) => `codepilot-${name}-${ver}.tgz`);
      const missing = legacyNames.filter((name) => !sums.has(name));
      if (missing.length > 0) {
        throw new Error(
          `this legacy npm-prefix installation cannot be updated automatically (release lacks ${missing.join(", ")}); reinstall with the release installer`,
        );
      }
      const verify = opts.verifyAttestation ?? defaultVerifyAttestation;
      const tarballs: string[] = [];
      for (const file of legacyNames) {
        const url = `${githubDl()}/${repo}/releases/download/${tag}/${file}`;
        const dest = join(tmp, file);
        log(`↓ ${file}`);
        await downloadFile(url, dest, fetchImpl);
        const expected = sums.get(file);
        if (!expected) throw new Error(`SHA256SUMS.txt has no entry for ${file}`);
        const actual = createHash("sha256").update(readFileSync(dest)).digest("hex");
        if (actual !== expected) {
          throw new Error(`checksum mismatch for ${file}`);
        }
        verify(dest, repo);
        tarballs.push(dest);
      }
      npmInstallPrefix(check.installRoot, tarballs);
    }
    writeUpdateState(check.installRoot, {
      lastAppliedVersion: ver,
      lastAppliedAt: new Date().toISOString(),
      previousVersion: check.current,
    });
    log(`Updated to ${ver}. Restart CodePilot to load the new version.`);
    return ver;
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * Check once; if a newer release exists, apply in-place update unless checkOnly.
 */
export async function runUpdateCheck(opts: SelfUpdateOptions = {}): Promise<UpdateCheckResult | null> {
  const log = opts.log ?? defaultLog;
  try {
    const check = await checkForUpdate(opts);
    if (!check) return null;
    writeUpdateState(check.installRoot!, {
      lastCheckedAt: new Date().toISOString(),
      lastCheckedVersion: check.latest,
    });
    if (!check.available) {
      return check;
    }
    log(`Update available: ${check.current} → ${check.latest}`);
    if (opts.checkOnly) return check;
    await applyUpdate(check, opts);
    return { ...check, current: check.latest, available: false };
  } catch (err) {
    log(`Update check failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * Start the process-lifetime updater: one check now, then every 24h.
 * Safe to call once per process; subsequent calls are no-ops.
 */
export function startSelfUpdateWatcher(opts: SelfUpdateOptions = {}): SelfUpdateWatcherHandle {
  const checkNow = () => runUpdateCheck(opts);

  if (watcherStarted || opts.disabled || envDisabled()) {
    return {
      checkNow,
      stop: () => undefined,
    };
  }
  watcherStarted = true;

  // Non-blocking startup check.
  void checkNow();

  const timer = setInterval(() => {
    void checkNow();
  }, DAY_MS);
  // Don't keep the process alive solely for updates.
  timer.unref?.();

  return {
    checkNow,
    stop: () => {
      clearInterval(timer);
      watcherStarted = false;
    },
  };
}

/** Test helper: reset the singleton so another watcher can start. */
export function resetSelfUpdateWatcherForTests(): void {
  watcherStarted = false;
}

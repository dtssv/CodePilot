// Clipboard image extraction for paste-into-prompt. No portable Node API
// exists, so platform helpers are shelled out with hard timeouts; absence of
// every helper — or a clipboard with no image — resolves null rather than
// throwing, since paste must never break typing.

import { spawnSync } from "node:child_process";
import { readFileSync, unlinkSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

export interface ClipboardImage {
  bytes: Buffer;
  mimeType: string;
}

const TIMEOUT_MS = 3000;
/** png first: screenshots dominate clipboard images; jpeg/webp/gif follow. */
const MIME_PREF = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

function run(cmd: string, args: string[]): Buffer | null {
  try {
    const res = spawnSync(cmd, args, {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (res.error || res.status !== 0 || !res.stdout?.length) return null;
    return Buffer.from(res.stdout);
  } catch {
    return null;
  }
}

/** Offered clipboard image types on Linux, e.g. wl-paste --list-types output. */
export function pickImageMimeType(types: readonly string[]): string | null {
  const norm = types.map((t) => t.trim().split(";")[0]!.toLowerCase()).filter(Boolean);
  for (const pref of MIME_PREF) if (norm.includes(pref)) return pref;
  return norm.find((t) => t.startsWith("image/") && MIME_PREF.includes(t as never)) ?? null;
}

/** PNG magic bytes — osascript emits «data PNG…» wrappers we strip instead. */
function looksLikeImage(buf: Buffer): boolean {
  if (buf.length < 8) return false;
  const png = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const jpg = buf[0] === 0xff && buf[1] === 0xd8;
  const gif = buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46;
  const webp = buf.length > 12 && buf.subarray(8, 12).toString("ascii") === "WEBP";
  return png || jpg || gif || webp;
}

function mimeForBytes(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
  if (buf[0] === 0x47) return "image/gif";
  if (buf.length > 12 && buf.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return "image/png";
}

function readMacClipboardImage(): ClipboardImage | null {
  // pngpaste writes the PNG straight to stdout with `-`.
  const direct = run("pngpaste", ["-"]);
  if (direct && looksLikeImage(direct)) return { bytes: direct, mimeType: mimeForBytes(direct) };
  // Fallback: osascript can emit the clipboard PNG as hex inside «data PNG…».
  const script =
    'try\nset d to (the clipboard as «class PNGf»)\nreturn d\non error\nreturn ""\nend try';
  const out = run("osascript", ["-e", script]);
  if (!out) return null;
  const text = out.toString("utf8").trim();
  const m = text.match(/«data PNGf([0-9A-Fa-f]+)»/);
  if (!m) return null;
  const bytes = Buffer.from(m[1]!, "hex");
  return looksLikeImage(bytes) ? { bytes, mimeType: "image/png" } : null;
}

function readLinuxClipboardImage(): ClipboardImage | null {
  if (process.env.WAYLAND_DISPLAY) {
    const list = run("wl-paste", ["--list-types"]);
    if (list) {
      const mime = pickImageMimeType(list.toString("utf8").split("\n"));
      if (mime) {
        const bytes = run("wl-paste", ["--type", mime]);
        if (bytes && looksLikeImage(bytes)) return { bytes, mimeType: mimeForBytes(bytes) };
      }
    }
  }
  if (process.env.DISPLAY) {
    for (const mime of MIME_PREF) {
      const bytes = run("xclip", ["-selection", "clipboard", "-t", mime, "-o"]);
      if (bytes && looksLikeImage(bytes)) return { bytes, mimeType: mimeForBytes(bytes) };
    }
  }
  return null;
}

/** WSL detection shared by clipboard and keybinding decisions. Environment
 * variables cover normal launches; shells started without them (systemd user
 * services, some terminal launchers) fall back to the kernel signature in
 * /proc/version. */
export function isWsl(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP || env.WSLENV) return true;
  try {
    return existsSync("/proc/version") && /microsoft/i.test(readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

/** PowerShell script extracting the clipboard image to a PNG file. The path
 * is single-quote-escaped for PowerShell. Visible for tests. */
export function windowsClipboardScript(psPath: string): string {
  const escaped = psPath.replaceAll("'", "''");
  return [
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    `$path = '${escaped}'`,
    "$img = [System.Windows.Forms.Clipboard]::GetImage()",
    "if ($img) { $img.Save($path, [System.Drawing.Imaging.ImageFormat]::Png); Write-Output 'ok' } else { Write-Output 'empty' }",
  ].join("; ");
}

/** Clipboard image through the Windows clipboard — native win32 directly,
 * WSL through powershell.exe interop with a wslpath-translated temp file.
 * WinForms converts whatever the clipboard holds (bitmap, DIB, enhanced
 * metafile screenshots) to PNG, so the result is always image/png. */
function readWindowsClipboardImage(wsl: boolean): ClipboardImage | null {
  const tmpFile = join(tmpdir(), `codepilot-clip-${randomUUID()}.png`);
  try {
    let psPath = tmpFile;
    if (wsl) {
      // powershell.exe writes through the Windows filesystem view — translate
      // the Linux temp path. Native Windows uses the temp path as-is.
      const translated = run("wslpath", ["-w", tmpFile]);
      if (!translated) return null;
      const winPath = translated.toString("utf8").trim();
      if (!winPath) return null;
      psPath = winPath;
    }
    const out = run("powershell.exe", ["-NoProfile", "-Command", windowsClipboardScript(psPath)]);
    if (!out || out.toString("utf8").trim() !== "ok") return null;
    let bytes: Buffer;
    try {
      bytes = readFileSync(tmpFile);
    } catch {
      return null;
    }
    return bytes.length > 0 && looksLikeImage(bytes) ? { bytes, mimeType: "image/png" } : null;
  } finally {
    try {
      unlinkSync(tmpFile);
    } catch {
      // temp cleanup is best-effort
    }
  }
}

/** Image currently on the system clipboard, or null when none/unreadable. */
export function readClipboardImage(platform: string = process.platform): ClipboardImage | null {
  if (platform === "darwin") return readMacClipboardImage();
  if (platform === "win32") return readWindowsClipboardImage(false);
  if (platform === "linux") {
    // In WSL the user-visible clipboard is the Windows one — copy in Windows,
    // paste in the terminal. WSLg's Linux-side clipboard servers only mirror
    // it when the interop bridge is running, so the Windows clipboard is the
    // authoritative source.
    if (isWsl()) return readWindowsClipboardImage(true) ?? readLinuxClipboardImage();
    return readLinuxClipboardImage();
  }
  return null;
}

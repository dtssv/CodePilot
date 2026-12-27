/**
 * Clipboard writes for the terminal UI. There is no portable Node API, so we
 * shell out to the platform helper and fall back to the OSC 52 escape sequence,
 * which the terminal emulator itself forwards to the system clipboard.
 */
import { spawnSync } from "node:child_process";

/** Clipboard helper commands per platform, most preferred first. */
export function clipboardCandidates(platform: string = process.platform): string[][] {
  if (platform === "darwin") return [["pbcopy"]];
  if (platform === "win32") return [["clip"]];
  return [
    ["wl-copy", "--type", "text/plain"],
    ["xclip", "-selection", "clipboard"],
    ["xsel", "--clipboard", "--input"],
  ];
}

const OSC52_MAX = 100_000;

/**
 * Put `text` on the clipboard. Returns how it succeeded so the caller can tell
 * the user whether to copy by hand instead.
 */
export function copyToClipboard(text: string, opts: { platform?: string; write?: (chunk: string) => void } = {}): "command" | "osc52" | "failed" {
  for (const [cmd, ...args] of clipboardCandidates(opts.platform)) {
    const res = spawnSync(cmd, args, {
      input: text,
      stdio: ["pipe", "ignore", "ignore"],
      timeout: 3000,
    });
    if (!res.error && res.status === 0) return "command";
  }
  // OSC 52: `ESC ] 52 ; c ; <base64> BEL`. Skipped for huge payloads — some
  // terminals drop them, and a device code is short enough to retype.
  const b64 = Buffer.from(text, "utf-8").toString("base64");
  if (b64.length > OSC52_MAX) return "failed";
  const write = opts.write ?? ((chunk: string) => void process.stdout.write(chunk));
  try {
    write(`\u001B]52;c;${b64}\u0007`);
    return "osc52";
  } catch {
    return "failed";
  }
}

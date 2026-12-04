// Unit tests for the Windows/WSL clipboard extraction surface: the detection
// logic and script construction are platform-independent even though the
// PowerShell roundtrip itself only runs on Windows/WSL.

import { describe, expect, it } from "vitest";
import { isWsl, windowsClipboardScript } from "../src/ui/clipboardImage.js";

describe("isWsl", () => {
  it("detects the WSL environment variables", () => {
    expect(isWsl({ WSL_DISTRO_NAME: "Ubuntu" } as NodeJS.ProcessEnv)).toBe(true);
    expect(isWsl({ WSL_INTEROP: "/run/WSL/8_interop" } as NodeJS.ProcessEnv)).toBe(true);
    expect(isWsl({ WSLENV: "PATH/p" } as NodeJS.ProcessEnv)).toBe(true);
  });

  it("falls back to the /proc/version kernel signature", () => {
    // On the macOS/Linux dev host /proc/version either does not exist or does
    // not mention microsoft — the fallback must not false-positive here.
    expect(isWsl({} as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe("windowsClipboardScript", () => {
  it("embeds the target path single-quote-escaped", () => {
    const script = windowsClipboardScript("C:\\Temp\\clip.png");
    expect(script).toContain("$path = 'C:\\Temp\\clip.png'");
    expect(script).toContain("[System.Windows.Forms.Clipboard]::GetImage()");
    expect(script).toContain("ImageFormat]::Png");
  });

  it("escapes single quotes by doubling them", () => {
    const script = windowsClipboardScript("C:\\Users\\o'brien\\clip.png");
    expect(script).toContain("o''brien");
    // no unescaped lone quote inside the path literal
    expect(script).not.toContain("$path = 'C:\\Users\\o'brien");
  });

  it("reports ok/empty so the caller can tell capture success apart", () => {
    const script = windowsClipboardScript("x");
    expect(script).toContain("Write-Output 'ok'");
    expect(script).toContain("Write-Output 'empty'");
  });
});

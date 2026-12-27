import type { BrowserConfig } from "@codepilot/contracts/browser.js";
import { createDesktopBackend, type DesktopBackendChannel } from "./backendDesktop.js";
import { createPlaywrightBackend, resolveBrowserExecutable } from "./backendPlaywright.js";
import { BrowserError } from "./errors.js";
import type { BrowserBackend } from "./types.js";

export interface DefaultBackendFactoryOptions {
  /** Live lookup of the session's desktop-host channel, consulted at backend
   * acquisition time (first browser operation) — attachments that arrive
   * after session creation still take effect, and a detach before first use
   * falls back cleanly. */
  desktopChannel?: () => DesktopBackendChannel | undefined;
}

/** Default backend factory: backend selection is `desktop` when an attachment
 * is live (auto prefers it — a visible browser the user can watch and seize),
 * controlled Chromium otherwise. The factory is lazy — nothing launches until
 * the first browser operation — and a missing browser binary fails with
 * guidance, never an implicit download. */
export function createDefaultBackendFactory(config: BrowserConfig, options?: DefaultBackendFactoryOptions): () => Promise<BrowserBackend> {
  return async () => {
    const preference = config.backend ?? "auto";
    const channel = options?.desktopChannel?.();
    if ((preference === "auto" || preference === "desktop") && channel) {
      return createDesktopBackend({
        channel,
        allowLocal: config.allowLocal === true,
      });
    }
    if (preference === "desktop") {
      throw new BrowserError(
        "unsupported",
        "browser.backend is 'desktop' but no desktop client is attached for this session. " +
          "Open the browser panel in the desktop app, or use backend 'auto'/'playwright'.",
      );
    }
    const executablePath = resolveBrowserExecutable({
      executablePath: config.executablePath,
    });
    if (!executablePath) {
      throw new BrowserError(
        "unsupported",
        "no browser executable found. Install Chrome/Edge/Chromium, point " +
          "browser.executablePath (or CODEPILOT_BROWSER_EXECUTABLE) at a browser binary, or install " +
          "a Playwright browser into the user cache. CodePilot never downloads a browser implicitly.",
      );
    }
    return createPlaywrightBackend({
      executablePath,
      headless: config.headless ?? true,
      extensions: config.extensions,
      allowLocal: config.allowLocal === true,
    });
  };
}

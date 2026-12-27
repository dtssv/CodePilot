import { join } from "node:path";
import { app } from "electron";
import type { ServeInfo } from "@codepilot/protocol/serve-info";
import { loadSettings, type DesktopSettings } from "./settings.js";

export const settingsFile = join(app.getPath("userData"), "settings.json");
export const settings: DesktopSettings = loadSettings(settingsFile);

/** Port the shared daemon binds (and clients discover via serve.json). The
 * environment override lets isolated smoke/acceptance profiles avoid a local
 * production daemon's port. */
function daemonPortFromEnv(): number {
  const raw = process.env.CODEPILOT_DESKTOP_DAEMON_PORT?.trim();
  if (!raw) return 18765;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 18765;
}
export const DAEMON_PORT = daemonPortFromEnv();

export const hostState: {
  daemon: ServeInfo | null;
  webRootPath: string | null;
  currentFolder: string | null;
} = {
  daemon: null,
  webRootPath: null,
  currentFolder: null,
};

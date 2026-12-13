/**
 * Plugin (extension) update checks — separate from the engine (~/.codepilot) updater.
 * Compares this VSIX's package.json version to GitHub Releases latest tag.
 */

import * as vscode from "vscode";

import { compareVersions, normalizeVersion } from "@codepilot/contracts/versionCompare.js";
import { nls } from "./nls.js";

const DEFAULT_REPO = "dtssv/CodePilot";
const RELEASES_URL = "https://github.com/dtssv/CodePilot/releases";


export interface ExtensionUpdateCheck {
  channel: "plugin";
  current: string;
  latest: string | null;
  available: boolean;
  releasesUrl: string;
}

export async function checkExtensionUpdate(
  currentVersion: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ExtensionUpdateCheck> {
  const repo = process.env.CODEPILOT_REPO ?? DEFAULT_REPO;
  const current = normalizeVersion(currentVersion);
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "codepilot-vscode",
      },
    });
    if (!res.ok) {
      return { channel: "plugin", current, latest: null, available: false, releasesUrl: RELEASES_URL };
    }
    const json = (await res.json()) as { tag_name?: string };
    const latest = json.tag_name ? normalizeVersion(json.tag_name) : null;
    return {
      channel: "plugin",
      current,
      latest,
      available: latest !== null && compareVersions(latest, current) > 0,
      releasesUrl: RELEASES_URL,
    };
  } catch {
    return { channel: "plugin", current, latest: null, available: false, releasesUrl: RELEASES_URL };
  }
}

/** Notify once if a newer extension release exists. Does not update the engine. */
export async function notifyExtensionUpdateIfAvailable(
  context: vscode.ExtensionContext,
  fetchImpl?: typeof fetch,
): Promise<void> {
  const current = context.extension.packageJSON.version as string;
  const check = await checkExtensionUpdate(current, fetchImpl);
  if (!check.available || !check.latest) return;

  const openReleases = nls("Open Releases");
  const choice = await vscode.window.showInformationMessage(
    nls(
      "CodePilot extension update available: {0} → {1}. Download the .vsix from Releases (engine updates are separate: Settings → Updates, or `codepilot update`).",
      check.current,
      check.latest,
    ),
    openReleases,
  );
  if (choice === openReleases) {
    await vscode.env.openExternal(vscode.Uri.parse(check.releasesUrl));
  }
}

export async function runCheckUpdatesCommand(
  context: vscode.ExtensionContext,
  fetchImpl?: typeof fetch,
): Promise<void> {
  const current = context.extension.packageJSON.version as string;
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: nls("CodePilot: checking extension update…"),
    },
    async () => {
      const check = await checkExtensionUpdate(current, fetchImpl);
      const openReleases = nls("Open Releases");
      if (check.available && check.latest) {
        const choice = await vscode.window.showInformationMessage(
          nls(
            "Extension {0} → {1} available. Engine updates: use CodePilot Settings → Updates or `codepilot update`.",
            check.current,
            check.latest,
          ),
          openReleases,
        );
        if (choice === openReleases) {
          await vscode.env.openExternal(vscode.Uri.parse(check.releasesUrl));
        }
      } else {
        void vscode.window.showInformationMessage(
          nls(
            "CodePilot extension is up to date ({0}). Engine updates are checked separately in Settings → Updates.",
            check.current,
          ),
        );
      }
    },
  );
}

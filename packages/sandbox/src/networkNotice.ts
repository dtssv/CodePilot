// One-time notice for the default network policy: bash egress goes through an
// empty-allowlist proxy and web_fetch / web_search ask once per domain.
// Shown once per user (marker file under ~/.codepilot/notices), and only when
// the user has not chosen a network setting themselves.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";

/** Marker-file id under `~/.codepilot/notices/`. Bump it to show a revised
 * notice once more. */
const NETWORK_DEFAULTS_NOTICE_ID = "network-defaults";

/** The notice text, or undefined when the user already configured
 * `sandbox.network` or `permissions.network` (nothing changed for them). */
export function networkDefaultsNoticeText(
  config: Pick<CodepilotConfig, "sandbox" | "permissions">,
): string | undefined {
  if (config.sandbox?.network !== undefined) return undefined;
  if (config.permissions?.network !== undefined) return undefined;
  return (
    "Network defaults changed: web_fetch / web_search now ask once per domain " +
    "(documentation and package-registry sites are pre-approved; choose \"Always\" to allow a domain " +
    "for this session or \"Always (project)\" to save it), and sandboxed bash reaches the network only " +
    "through an allowlist proxy (sandbox.network.allow) or a user-approved escalate_sandbox " +
    "(the Landlock backend cannot restrict egress and keeps full network).\n" +
    "To restore the previous behaviour set \"sandbox\": { \"network\": \"full\" } in ~/.codepilot/config.json " +
    "(\"permissions\": { \"network\": \"full\" } restores only the web tools). See docs/CONFIG.md \"Network defaults\"."
  );
}

/**
 * The notice the first time it is requested for this user, then undefined
 * forever (marker `~/.codepilot/notices/<id>`). Best-effort: if the marker
 * cannot be written the notice is suppressed rather than repeated.
 */
export async function takeNetworkDefaultsNotice(
  config: Pick<CodepilotConfig, "sandbox" | "permissions">,
  opts?: { home?: string },
): Promise<string | undefined> {
  const text = networkDefaultsNoticeText(config);
  if (!text) return undefined;
  const marker = join(opts?.home ?? homedir(), ".codepilot", "notices", NETWORK_DEFAULTS_NOTICE_ID);
  try {
    await readFile(marker);
    return undefined; // already shown
  } catch {
    /* not shown yet */
  }
  try {
    await mkdir(dirname(marker), { recursive: true });
    await writeFile(marker, `${new Date().toISOString()}\n`, "utf-8");
  } catch {
    return undefined;
  }
  return text;
}

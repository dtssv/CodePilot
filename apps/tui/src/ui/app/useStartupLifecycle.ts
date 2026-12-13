// Startup lifecycle extracted from App.tsx: custom slash-command discovery
// (with /reload re-entry), the first-run setup-guide auto-open, the one-time
// network-defaults notice, and the sandbox-enforcement notice. One concept:
// what the app does once at startup (and how to re-run command discovery).
// Effects and useCallback dependency arrays are verbatim from App.tsx.

import React from "react";
import {
  discoverSlashCommands,
  type SandboxStatus,
  type SessionPublic,
  type SlashCommand,
} from "@codepilot/core";
import { sandboxStatusNotice } from "./sandboxStatus.js";
import { BUILTIN_COMMAND_NAMES } from "../commands.js";
import type { TuiAction } from "../stateCore.js";

export interface StartupLifecycleCtx {
  session: SessionPublic;
  cwd: string;
  dispatch: React.Dispatch<TuiAction>;
  setShowSetup: (v: boolean) => void;
}

export function useStartupLifecycle(ctx: StartupLifecycleCtx): {
  customCommands: SlashCommand[];
  reloadCustomCommands: () => Promise<void>;
} {
  const { session, cwd, dispatch, setShowSetup } = ctx;
  const [customCommands, setCustomCommands] = React.useState<SlashCommand[]>([]);

  // Slash-command discovery is a plain callback so /reload can re-run it after
  // command files change on disk; the mount effect is the same call once.
  const reloadCustomCommands = React.useCallback(async () => {
    try {
      const { commands, warnings } = await discoverSlashCommands(cwd, {
        reservedNames: BUILTIN_COMMAND_NAMES,
        ...(session.meta ? { trusted: session.meta.getProjectTrust().trusted } : {}),
      });
      setCustomCommands(commands);
      if (warnings.length > 0) {
        dispatch({
          type: "set-notice",
          text: `Custom command warnings:\n${warnings.slice(0, 5).join("\n")}`,
        });
      }
    } catch (err) {
 // Discovery is best-effort; don't block the UI on failure.
      setCustomCommands([]);
      dispatch({
        type: "set-notice",
        text: `Custom command discovery failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }, [cwd, session]);
  React.useEffect(() => {
    void reloadCustomCommands();
  }, [reloadCustomCommands]);

 // First-run setup guide: auto-open once when the user has never been shown
 // it (no `onboardedAt` marker in the user config). Completing OR skipping the
 // guide stamps the marker so it never auto-opens again; `/setup` re-runs it.
  React.useEffect(() => {
    try {
      const cfg = session.meta.getConfig() as { onboardedAt?: unknown };
      if (cfg.onboardedAt === undefined || cfg.onboardedAt === null) {
        setShowSetup(true);
      }
    } catch {
  // Config unavailable — skip auto-open rather than block the UI.
    }
  // Run once on mount; re-opening is handled by the `/setup` command.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // One-time notice about the default network policy (domain approval for web
  // tools, proxied bash egress). Skipped when the user already configured
  // sandbox.network / permissions.network; a marker keeps it to one showing.
  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { takeNetworkDefaultsNotice } = await import("@codepilot/core");
        const text = await takeNetworkDefaultsNotice(
          session.meta.getConfig() as Parameters<typeof takeNetworkDefaultsNotice>[0],
        );
        if (text && !cancelled) dispatch({ type: "set-notice", text });
      } catch {
        /* best-effort */
      }
    })();
    return () => {
      cancelled = true;
    };
  // Once per mount, like the setup guide above.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Surface partial or missing OS enforcement once per session. The sandbox
  // can still be useful in partial mode, but the user must not mistake it for
  // full filesystem+network confinement.
  React.useEffect(() => {
    try {
      const status = (session as unknown as { getSandboxStatus?: () => SandboxStatus | null }).getSandboxStatus?.();
      if (!status) return;
      const text = sandboxStatusNotice(status);
      if (text) dispatch({ type: "set-notice", text });
    } catch {
      /* status is informational only */
    }
  }, [session]);
  return { customCommands, reloadCustomCommands };
}

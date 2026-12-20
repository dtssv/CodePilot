/**
 * Session lifecycle commands: connect/resume/reload/fork/login/trust. Split from commandHandlers.ts.
 */

import type { CommandResult } from "../commands.js";
import type { SlashCommandHost, SlashCommandOutcome } from "./slashTypes.js";
import { invalidateKeybindings } from "../keymap.js";
import { cloneNoticeCopy, forkNoticeCopy } from "@codepilot/ui-kit";

export async function handleConnect(
  result: Extract<CommandResult, { kind: "connect" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  host.setShowConnect(true);
  return { kind: "done" };
}

export async function handleSetup(
  result: Extract<CommandResult, { kind: "setup" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  host.setShowSetup(true);
  return { kind: "done" };
}

export async function handlePickSession(
  result: Extract<CommandResult, { kind: "pick-session" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  await host.openSessionPicker();
  return { kind: "done" };
}

export async function handleListSessions(
  result: Extract<CommandResult, { kind: "list-sessions" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  await host.openSessionPicker();
  return { kind: "done" };
}

export async function handleResume(
  result: Extract<CommandResult, { kind: "resume" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  await host.resumeSessionById(result.sessionId);
  return { kind: "done" };
}

export async function handleClear(
  result: Extract<CommandResult, { kind: "clear" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  // Archive the model-facing working context (task boundary), then
  // clear the visible log. Without the core call, /clear was purely
  // cosmetic — the model still saw the whole prior transcript.
  let archived = false;
  try {
    archived = await host.session.compaction.clearWorkingContext("user ran /clear");
  } catch {
    /* fall back to UI-only clear */
  }
  host.dispatch({ type: "clear" });
  host.dispatch({
    type: "set-notice",
    text: archived
      ? "Cleared — prior context archived; starting fresh (full transcript kept on disk)."
      : "Cleared.",
  });
  return { kind: "done" };
}

export async function handleExit(
  result: Extract<CommandResult, { kind: "exit" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  host.setExitPending(true);
  return { kind: "done" };
}

export async function handleReload(
  result: Extract<CommandResult, { kind: "reload" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  // Session-side resources (skills, agents, MCP servers) reconcile in
  // core; terminal-side resources (keybindings, custom slash commands)
  // re-resolve here. Both surfaces reload together so external edits
  // take effect with one command.
  const reloadable = host.session as unknown as { reload?: () => Promise<{
    skills: number; agents: number;
    mcpStarted: string[]; mcpStopped: string[]; mcpRestarted: string[];
    runtimeNote?: string;
  }> };
  if (typeof reloadable.reload !== "function") {
    host.dispatch({ type: "set-notice", text: "Reload is unavailable in this session." });
    return { kind: "done" };
  }
  try {
    const report = await reloadable.reload();
    invalidateKeybindings();
    await host.reloadCustomCommands();
    const mcpBits = [
      report.mcpStarted.length > 0 ? `started ${report.mcpStarted.join(", ")}` : "",
      report.mcpStopped.length > 0 ? `stopped ${report.mcpStopped.join(", ")}` : "",
      report.mcpRestarted.length > 0 ? `restarted ${report.mcpRestarted.join(", ")}` : "",
    ].filter(Boolean).join("; ");
    host.dispatch({
      type: "set-notice",
      text: `Reloaded: ${report.skills} skills, ${report.agents} agents` +
        (mcpBits ? ` · MCP ${mcpBits}` : " · MCP unchanged") +
        (report.runtimeNote ? ` · ${report.runtimeNote}` : "") +
        ` · keybindings + commands re-resolved`,
    });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Reload failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { kind: "done" };
}

export async function handleClone(
  result: Extract<CommandResult, { kind: "clone" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  // Clone duplicates the session at its current end — fork with
  // no cutoff — then switches into the copy. The original keeps
  // its own file and stays untouched.
  interface RemoteCloneSurface {
    fork(atEventIndex?: number): Promise<{ sessionId: string }>;
  }
  const remoteClone: RemoteCloneSurface | null =
    host.controller.kind === "remote" ? (host.session as unknown as RemoteCloneSurface) : null;
  void (async () => {
    try {
      const newId = (await host.session.history.fork()).id;
      host.dispatch({ type: "set-notice", text: cloneNoticeCopy() });
      await host.resumeSessionById(newId);
    } catch (err: unknown) {
      host.dispatch({
        type: "set-notice",
        text: `Clone failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  })();
  return { kind: "done" };
}

export async function handleFork(
  result: Extract<CommandResult, { kind: "fork" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  // Fork the session at a chosen user message: the picker lists
  // user messages newest-first, the fork inherits everything
  // before the picked index, and the session switches into the
  // new copy — the original stays untouched.
  interface RemoteForkSurface {
    forkPoints(): Promise<{ points: Array<{ index: number; text: string }> }>;
    fork(atEventIndex?: number): Promise<{ sessionId: string }>;
  }
  const remoteFork: RemoteForkSurface | null =
    host.controller.kind === "remote" ? (host.session as unknown as RemoteForkSurface) : null;
  void (async () => {
    try {
      let points: Array<{ index: number; text: string }>;
      if (remoteFork) {
        points = (await remoteFork.forkPoints()).points;
      } else {
        const events = host.session.history.getEvents();
        points = [];
        for (let i = 0; i < events.length; i++) {
          const e = events[i]!;
          if (e.type !== "message" || (e as { role?: string }).role !== "user") continue;
          const content = (e as { content?: unknown }).content;
          if (!Array.isArray(content)) continue;
          const text = content
            .filter((c): c is { type: "text"; text: string } => (c as { type?: string }).type === "text")
            .map((c) => c.text)
            .join("\n")
            .trim();
          if (text) points.push({ index: i, text: text.slice(0, 120) });
        }
      }
      if (points.length === 0) {
        host.dispatch({ type: "set-notice", text: "No user messages to fork from yet." });
        return;
      }
      const ordered = [...points].reverse();
      host.setSelectOverlay({
        title: "/fork  (pick the message to fork before — the original session is untouched)",
        emptyText: "(no user messages)",
        options: ordered.map((pt, i) => ({
          value: String(pt.index),
          label: `${i === 0 ? "●" : "○"} ${pt.text.split("\n")[0]!.slice(0, 80)}`,
          description: `event #${pt.index}`,
        })),
        onPick: (value) => {
          host.setSelectOverlay(null);
          void (async () => {
            try {
              const idx = Number(value);
              const newId = (await host.session.history.fork(idx)).id;
              host.dispatch({ type: "set-notice", text: forkNoticeCopy() });
              await host.resumeSessionById(newId);
            } catch (err: unknown) {
              host.dispatch({
                type: "set-notice",
                text: `Fork failed: ${err instanceof Error ? err.message : String(err)}`,
              });
            }
          })();
        },
      });
    } catch (err: unknown) {
      host.dispatch({
        type: "set-notice",
        text: `Fork failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  })();
  return { kind: "done" };
}

export async function handleRename(
  result: Extract<CommandResult, { kind: "rename" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  const applyRename = (name: string): void => {
    const trimmed = name.trim();
    void (async () => {
      try {
        if (host.controller.kind === "remote") {
          await host.controller.renameSession(host.session.id, trimmed);
        } else if (host.controller.kind === "core") {
          // Prefer the live session's setter when present: it updates
          // the in-memory title (fork inheritance, getTitle readers)
          // and persists the same sidecar renameSession writes.
          const live = host.session as unknown as { meta?: { setTitle?: (t: string) => Promise<void> } };
          if (live.meta?.setTitle) await live.meta.setTitle(trimmed);
          else await host.controller.core.renameSession(host.session.id, trimmed);
        } else {
          host.dispatch({ type: "set-notice", text: "Rename is not available in mock mode" });
          return;
        }
        host.dispatch({
          type: "set-notice",
          text: trimmed
            ? `Session renamed to "${trimmed}" — visible in /resume`
            : "Session name cleared — the derived title shows again",
        });
      } catch (err: unknown) {
        host.dispatch({
          type: "set-notice",
          text: `Rename failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    })();
  };
  if (result.name !== undefined) {
    applyRename(result.name);
  } else {
    host.setTextOverlay({
      title: "Rename session",
      placeholder: "new name — submit empty to clear…",
      allowEmptySubmit: true,
      onSubmit: (text) => {
        host.setTextOverlay(null);
        applyRename(text);
      },
    });
  }
  return { kind: "done" };
}

export async function handleLogin(
  result: Extract<CommandResult, { kind: "login" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  // Subscription sign-in: GitHub Copilot is the OAuth device-flow
  // provider today; the flow shows the short user code, opens the
  // verification page, and polls in the background — the notice
  // reports the outcome, no modal blocks the session.
  interface RemoteAuthSurface {
    copilotAuthStart(): Promise<{ state: string; userCode?: string; verificationUri?: string; error?: string }>;
    copilotAuthStatus(): Promise<{ state: string; userCode?: string; verificationUri?: string; error?: string }>;
  }
  const remoteAuth: RemoteAuthSurface | null =
    host.controller.kind === "remote" ? (host.session as unknown as RemoteAuthSurface) : null;
  const runCopilotLogin = () => {
  host.dispatch({ type: "set-notice", text: "Starting GitHub sign-in…" });
  void (async () => {
    const openBrowser = async (url: string) => {
      const { spawn: spawnChild } = await import("node:child_process");
      const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
      const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
      spawnChild(opener, args, { detached: true, stdio: "ignore" }).unref();
    };
    try {
      if (remoteAuth) {
        const snap = await remoteAuth.copilotAuthStart();
        if (snap.state === "error") {
          host.dispatch({ type: "set-notice", text: `Sign-in failed: ${snap.error ?? "unknown error"}` });
          return;
        }
        if (snap.verificationUri) void openBrowser(snap.verificationUri);
        host.dispatch({
          type: "set-notice",
          text: `GitHub sign-in: enter code ${snap.userCode ?? "?"} at ${snap.verificationUri ?? "the verification page"}`,
        });
        // Poll until the background flow settles.
        for (;;) {
          await new Promise((r) => setTimeout(r, 1500));
          const s = await remoteAuth.copilotAuthStatus();
          if (s.state === "authorized") {
            host.dispatch({ type: "set-notice", text: "Signed in — credential saved. Pick a model with /provider." });
            return;
          }
          if (s.state === "error") {
            host.dispatch({ type: "set-notice", text: `Sign-in failed: ${s.error ?? "unknown error"}` });
            return;
          }
          if (s.state === "idle") return; // cancelled elsewhere
        }
      } else {
        const { startCopilotDeviceFlow, pollCopilotDeviceFlow, persistProviderApiKey } = await import("@codepilot/core");
        const code = await startCopilotDeviceFlow();
        void openBrowser(code.verificationUri);
        host.dispatch({
          type: "set-notice",
          text: `GitHub sign-in: enter code ${code.userCode} at ${code.verificationUri}`,
        });
        const token = await pollCopilotDeviceFlow(code, {});
        await persistProviderApiKey("copilot", token.accessToken);
        host.dispatch({ type: "set-notice", text: "Signed in — credential saved. Pick a model with /provider." });
      }
    } catch (err: unknown) {
      host.dispatch({
        type: "set-notice",
        text: `Sign-in failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  })();
  };
  // Browser PKCE sign-in: the loopback server catches the redirect;
  // the flow is local-only because the browser must open here.
  const runChatGptLogin = () => {
    if (host.controller.kind === "remote") {
      host.dispatch({
        type: "set-notice",
        text: "ChatGPT sign-in needs a browser on this machine — run /login in a local session.",
      });
      return;
    }
    host.dispatch({ type: "set-notice", text: "Starting ChatGPT sign-in…" });
    void (async () => {
      // The pasted redirect URL races the loopback callback —
      // the fallback when the browser cannot reach the loopback
      // server. The paste overlay is terminal UI, so the promise
      // wiring lives here and core only races the two inputs.
      let resolvePaste: ((text: string) => void) | undefined;
      const manualCode = new Promise<string>((resolve) => {
        resolvePaste = resolve;
      });
      // Never resolve on its own: if the user never pastes, only
      // the loopback path can win the race.
      manualCode.catch(() => undefined);
      const controller = new AbortController();
      let overlayOpen = false;
      const closePasteOverlay = () => {
        if (overlayOpen) {
          overlayOpen = false;
          host.setTextOverlay(null);
        }
      };
      try {
        const core = await import("@codepilot/core");
        const credential = await core.loginChatGpt({
          deviceId: core.loadOrCreateDeviceId(),
          signal: controller.signal,
          manualCode,
          onAuthUrl: (url) => {
            void (async () => {
              const { spawn: spawnChild } = await import("node:child_process");
              const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
              const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
              spawnChild(opener, args, { detached: true, stdio: "ignore" }).unref();
            })();
            host.dispatch({
              type: "set-notice",
              text: "Complete sign-in in your browser — or paste the final redirect URL",
            });
            overlayOpen = true;
            host.setTextOverlay({
              title: "ChatGPT sign-in — paste the final redirect URL (Esc to cancel)",
              placeholder: "http://127.0.0.1:1455/auth/callback?code=…",
              onSubmit: (text) => {
                closePasteOverlay();
                resolvePaste?.(text);
              },
              onCancel: () => {
                overlayOpen = false;
                controller.abort();
              },
            });
          },
        });
        closePasteOverlay();
        core.saveChatGptCredential(credential);
        await core.persistProviderApiKey("openai", credential.access);
        host.dispatch({
          type: "set-notice",
          text: "Signed in with ChatGPT — credential saved. Pick a model with /provider.",
        });
      } catch (err: unknown) {
        closePasteOverlay();
        host.dispatch({
          type: "set-notice",
          text: `ChatGPT sign-in failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    })();
  };
  // Device codes can be entered on any machine, so remote sessions
  // run the same flow through the daemon — the browser opens on
  // the user's own machine either way.
  interface RemoteDeviceAuthSurface {
    deviceAuthStart(providerId: string): Promise<{ state: string; userCode?: string; verificationUri?: string; error?: string }>;
    deviceAuthStatus(providerId: string): Promise<{ state: string; userCode?: string; verificationUri?: string; error?: string }>;
  }
  const runRemoteDeviceLogin = (providerId: string, label: string) => {
    const surf = host.session as unknown as RemoteDeviceAuthSurface;
    host.dispatch({ type: "set-notice", text: `Starting ${label} sign-in…` });
    void (async () => {
      try {
        const snap = await surf.deviceAuthStart(providerId);
        if (snap.state === "error") {
          host.dispatch({ type: "set-notice", text: `Sign-in failed: ${snap.error ?? "unknown error"}` });
          return;
        }
        if (snap.verificationUri) {
          void (async () => {
            const { spawn: spawnChild } = await import("node:child_process");
            const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
            const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", snap.verificationUri!] : [snap.verificationUri!];
            spawnChild(opener, args, { detached: true, stdio: "ignore" }).unref();
          })();
        }
        host.dispatch({
          type: "set-notice",
          text: `${label} sign-in: enter code ${snap.userCode ?? "?"} at ${snap.verificationUri ?? "the verification page"}`,
        });
        for (;;) {
          await new Promise((r) => setTimeout(r, 1500));
          const s = await surf.deviceAuthStatus(providerId);
          if (s.state === "authorized") {
            host.dispatch({ type: "set-notice", text: `Signed in with ${label} — credential saved. Pick a model with /provider.` });
            return;
          }
          if (s.state === "error") {
            host.dispatch({ type: "set-notice", text: `Sign-in failed: ${s.error ?? "unknown error"}` });
            return;
          }
          if (s.state === "idle") return; // cancelled elsewhere
        }
      } catch (err: unknown) {
        host.dispatch({
          type: "set-notice",
          text: `Sign-in failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    })();
  };
  // Kimi uses the same device-code shape as Copilot: show the
  // short code, open the verification page, poll in background.
  const runKimiLogin = () => {
    if (host.controller.kind === "remote") {
      runRemoteDeviceLogin("kimi", "Kimi");
      return;
    }
    host.dispatch({ type: "set-notice", text: "Starting Kimi sign-in…" });
    void (async () => {
      try {
        const core = await import("@codepilot/core");
        const device = await core.startKimiDeviceAuthorization();
        void (async () => {
          const { spawn: spawnChild } = await import("node:child_process");
          const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
          const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", device.verificationUriComplete] : [device.verificationUriComplete];
          spawnChild(opener, args, { detached: true, stdio: "ignore" }).unref();
        })();
        host.dispatch({
          type: "set-notice",
          text: `Kimi sign-in: enter code ${device.userCode} at ${device.verificationUri}`,
        });
        const credential = await core.pollKimiDeviceAuthorization(device);
        core.saveKimiCredential(credential);
        await core.persistProviderApiKey("kimi", credential.access);
        host.dispatch({
          type: "set-notice",
          text: "Signed in with Kimi — credential saved. Pick a model with /provider.",
        });
      } catch (err: unknown) {
        host.dispatch({
          type: "set-notice",
          text: `Kimi sign-in failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    })();
  };
  // xAI uses the same device-code shape as Kimi and Copilot.
  const runXaiLogin = () => {
    if (host.controller.kind === "remote") {
      runRemoteDeviceLogin("xai", "xAI");
      return;
    }
    host.dispatch({ type: "set-notice", text: "Starting xAI sign-in…" });
    void (async () => {
      try {
        const core = await import("@codepilot/core");
        const device = await core.startXaiDeviceAuthorization();
        const target = device.verificationUriComplete ?? device.verificationUri;
        void (async () => {
          const { spawn: spawnChild } = await import("node:child_process");
          const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
          const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", target] : [target];
          spawnChild(opener, args, { detached: true, stdio: "ignore" }).unref();
        })();
        host.dispatch({
          type: "set-notice",
          text: `xAI sign-in: enter code ${device.userCode} at ${device.verificationUri}`,
        });
        const credential = await core.pollXaiDeviceAuthorization(device);
        core.saveXaiCredential(credential);
        await core.persistProviderApiKey("xai", credential.access);
        host.dispatch({
          type: "set-notice",
          text: "Signed in with xAI — credential saved. Pick a model with /provider.",
        });
      } catch (err: unknown) {
        host.dispatch({
          type: "set-notice",
          text: `xAI sign-in failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    })();
  };
  // Bare /login picks the subscription provider; the flows run in
  // the background and report through the notice surface.
  host.setSelectOverlay({
    title: "/login  (pick a subscription provider)",
    emptyText: "(no providers)",
    options: [
      { value: "copilot", label: "GitHub Copilot", description: "device-code sign-in" },
      { value: "chatgpt", label: "ChatGPT (OpenAI subscription)", description: "browser sign-in" },
      { value: "kimi", label: "Kimi Code (subscription)", description: "device-code sign-in" },
      { value: "xai", label: "xAI (SuperGrok / X Premium)", description: "device-code sign-in" },
    ],
    onPick: (value) => {
      host.setSelectOverlay(null);
      if (value === "chatgpt") runChatGptLogin();
      else if (value === "kimi") runKimiLogin();
      else if (value === "xai") runXaiLogin();
      else runCopilotLogin();
    },
  });
  return { kind: "done" };
}

export async function handleLogout(
  result: Extract<CommandResult, { kind: "logout" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  // Remove the stored subscription credential; the rest of the
  // provider preset (model choices) survives. Truthful no-op when
  // never signed in.
  interface RemoteLogoutSurface {
    providerLogout(providerId: string): Promise<{ removed: boolean }>;
  }
  const remoteOut: RemoteLogoutSurface | null =
    host.controller.kind === "remote" ? (host.session as unknown as RemoteLogoutSurface) : null;
  const runCopilotLogout = async () => {
    const removed = remoteOut
      ? (await remoteOut.providerLogout("copilot")).removed
      : await (await import("@codepilot/core")).clearProviderCredential("copilot");
    host.dispatch({
      type: "set-notice",
      text: removed
        ? "Signed out of GitHub Copilot — credential removed from this machine"
        : "No stored credential for GitHub Copilot",
    });
  };
  // ChatGPT sign-out strips the preset key and deletes the stored
  // OAuth bundle (refresh token included) — the subscription is
  // fully detached, not just the current access token.
  const runChatGptLogout = async () => {
    const core = await import("@codepilot/core");
    const bundleRemoved = await core.clearChatGptCredential();
    const keyRemoved = remoteOut
      ? (await remoteOut.providerLogout("openai")).removed
      : await core.clearProviderCredential("openai");
    host.dispatch({
      type: "set-notice",
      text: bundleRemoved || keyRemoved
        ? "Signed out of ChatGPT — credential removed from this machine"
        : "No stored credential for ChatGPT",
    });
  };
  const runKimiLogout = async () => {
    const core = await import("@codepilot/core");
    const bundleRemoved = await core.clearKimiCredential();
    const keyRemoved = remoteOut
      ? (await remoteOut.providerLogout("kimi")).removed
      : await core.clearProviderCredential("kimi");
    host.dispatch({
      type: "set-notice",
      text: bundleRemoved || keyRemoved
        ? "Signed out of Kimi — credential removed from this machine"
        : "No stored credential for Kimi",
    });
  };
  const runXaiLogout = async () => {
    const core = await import("@codepilot/core");
    const bundleRemoved = await core.clearXaiCredential();
    const keyRemoved = remoteOut
      ? (await remoteOut.providerLogout("xai")).removed
      : await core.clearProviderCredential("xai");
    host.dispatch({
      type: "set-notice",
      text: bundleRemoved || keyRemoved
        ? "Signed out of xAI — credential removed from this machine"
        : "No stored credential for xAI",
    });
  };
  host.setSelectOverlay({
    title: "/logout  (pick a subscription provider)",
    emptyText: "(no providers)",
    options: [
      { value: "copilot", label: "GitHub Copilot", description: "remove device-flow credential" },
      { value: "chatgpt", label: "ChatGPT (OpenAI subscription)", description: "remove OAuth credential" },
      { value: "kimi", label: "Kimi Code (subscription)", description: "remove device-flow credential" },
      { value: "xai", label: "xAI (SuperGrok / X Premium)", description: "remove device-flow credential" },
    ],
    onPick: (value) => {
      host.setSelectOverlay(null);
      void (async () => {
        try {
          if (value === "chatgpt") await runChatGptLogout();
          else if (value === "kimi") await runKimiLogout();
          else if (value === "xai") await runXaiLogout();
          else await runCopilotLogout();
        } catch (err: unknown) {
          host.dispatch({
            type: "set-notice",
            text: `Sign-out failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      })();
    },
  });
  return { kind: "done" };
}

export async function handleTrust(
  result: Extract<CommandResult, { kind: "trust" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  const s = host.session as unknown as {
    meta?: {
      getProjectTrust?: () => Promise<{ trusted: boolean; undecided: boolean; resourcesPresent: boolean }> | { trusted: boolean; undecided: boolean; resourcesPresent: boolean };
      setProjectTrust?: (trusted: boolean) => Promise<void>;
    };
  };
  if (typeof s.meta?.setProjectTrust !== "function") {
    host.dispatch({ type: "set-notice", text: "Project trust is not available on this session." });
    return { kind: "done" };
  }
  try {
    const before = typeof s.meta?.getProjectTrust === "function" ? await s.meta.getProjectTrust() : undefined;
    if (before && !before.resourcesPresent) {
      host.dispatch({
        type: "set-notice",
        text: "This project carries no trust-gated resources — nothing to decide.",
      });
      return { kind: "done" };
    }
    const grant = result.revoke !== true;
    await s.meta!.setProjectTrust!(grant);
    host.dispatch({
      type: "set-notice",
      text: grant
        ? "Project trusted. Config, MCP servers, skills and workspace instructions reloaded."
        : "Trust revoked. Project resources unloaded on reload.",
    });
    host.refreshTranscript();
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Trust failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { kind: "done" };
}

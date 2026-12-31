/**
 * Session lifecycle commands: connect/resume/reload/fork/login/trust. Split from commandHandlers.ts.
 */

import { cloneNoticeCopy, forkNoticeCopy, projectTrustCopy, projectTrustFailedCopy } from "@codepilot/ui-kit";
import { tuiConfigRpc } from "../../configRpc.js";
import { t } from "../../i18n.js";
import type { CommandResult } from "../commands.js";
import { invalidateKeybindings } from "../keymap.js";
import type { SlashCommandHost, SlashCommandOutcome } from "./slashTypes.js";

export async function handleConnect(_result: Extract<CommandResult, { kind: "connect" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  host.setShowConnect(true);
  return { kind: "done" };
}

export async function handleSetup(_result: Extract<CommandResult, { kind: "setup" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  host.setShowSetup(true);
  return { kind: "done" };
}

export async function handlePickSession(_result: Extract<CommandResult, { kind: "pick-session" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  await host.openSessionPicker();
  return { kind: "done" };
}

export async function handleListSessions(_result: Extract<CommandResult, { kind: "list-sessions" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  await host.openSessionPicker();
  return { kind: "done" };
}

export async function handleResume(result: Extract<CommandResult, { kind: "resume" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  await host.resumeSessionById(result.sessionId);
  return { kind: "done" };
}

export async function handleClear(_result: Extract<CommandResult, { kind: "clear" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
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
    text: archived ? t("Cleared — prior context archived; starting fresh (full transcript kept on disk).") : "Cleared.",
  });
  return { kind: "done" };
}

export async function handleExit(_result: Extract<CommandResult, { kind: "exit" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  host.setExitPending(true);
  return { kind: "done" };
}

export async function handleReload(_result: Extract<CommandResult, { kind: "reload" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  // Session-side resources (skills, agents, MCP servers) reconcile in
  // core; terminal-side resources (keybindings, custom slash commands)
  // re-resolve here. Both surfaces reload together so external edits
  // take effect with one command.
  const reloadable = host.session as unknown as {
    reload?: () => Promise<{
      skills: number;
      agents: number;
      mcpStarted: string[];
      mcpStopped: string[];
      mcpRestarted: string[];
      runtimeNote?: string;
    }>;
  };
  if (typeof reloadable.reload !== "function") {
    host.dispatch({
      type: "set-notice",
      text: "Reload is unavailable in this session.",
    });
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
    ]
      .filter(Boolean)
      .join("; ");
    host.dispatch({
      type: "set-notice",
      text:
        `Reloaded: ${report.skills} skills, ${report.agents} agents` +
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

export async function handleClone(_result: Extract<CommandResult, { kind: "clone" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  // Clone duplicates the session at its current end — fork with
  // no cutoff — then switches into the copy. The original keeps
  // its own file and stays untouched.
  interface RemoteCloneSurface {
    fork(atEventIndex?: number): Promise<{ sessionId: string }>;
  }
  const _remoteClone: RemoteCloneSurface | null = host.controller.kind === "remote" ? (host.session as unknown as RemoteCloneSurface) : null;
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

export async function handleFork(_result: Extract<CommandResult, { kind: "fork" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  // Fork the session at a chosen user message: the picker lists
  // user messages newest-first, the fork inherits everything
  // before the picked index, and the session switches into the
  // new copy — the original stays untouched.
  interface RemoteForkSurface {
    forkPoints(): Promise<{ points: Array<{ index: number; text: string }> }>;
    fork(atEventIndex?: number): Promise<{ sessionId: string }>;
  }
  const remoteFork: RemoteForkSurface | null = host.controller.kind === "remote" ? (host.session as unknown as RemoteForkSurface) : null;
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
        host.dispatch({
          type: "set-notice",
          text: "No user messages to fork from yet.",
        });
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

export async function handleRename(result: Extract<CommandResult, { kind: "rename" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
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
          const live = host.session as unknown as {
            meta?: { setTitle?: (t: string) => Promise<void> };
          };
          if (live.meta?.setTitle) await live.meta.setTitle(trimmed);
          else await host.controller.core.renameSession(host.session.id, trimmed);
        } else {
          host.dispatch({
            type: "set-notice",
            text: "Rename is not available in mock mode",
          });
          return;
        }
        host.dispatch({
          type: "set-notice",
          text: trimmed ? `Session renamed to "${trimmed}" — visible in /resume` : t("Session name cleared — the derived title shows again"),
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

async function openExternalUrl(url: string): Promise<void> {
  const { spawn: spawnChild } = await import("node:child_process");
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  spawnChild(opener, args, { detached: true, stdio: "ignore" }).unref();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runCopilotLogin(host: SlashCommandHost): void {
  // Subscription sign-in: GitHub Copilot is an OAuth device-flow provider.
  // The protocol server hosts the flow and persists the token; this client
  // shows the short code, opens the verification page, and polls the status.
  host.dispatch({ type: "set-notice", text: "Starting GitHub sign-in…" });
  void (async () => {
    try {
      const rpc = tuiConfigRpc();
      const snap = await rpc.copilotAuthStart();
      if (snap.state === "error") {
        host.dispatch({
          type: "set-notice",
          text: `Sign-in failed: ${snap.error ?? "unknown error"}`,
        });
        return;
      }
      if (snap.verificationUri) void openExternalUrl(snap.verificationUri);
      host.dispatch({
        type: "set-notice",
        text: `GitHub sign-in: enter code ${snap.userCode ?? "?"} at ${snap.verificationUri ?? "the verification page"}`,
      });
      for (;;) {
        await sleep(1500);
        const s = await rpc.copilotAuthStatus();
        if (s.state === "authorized") {
          host.dispatch({
            type: "set-notice",
            text: "Signed in — credential saved. Pick a model with /provider.",
          });
          return;
        }
        if (s.state === "error") {
          host.dispatch({
            type: "set-notice",
            text: `Sign-in failed: ${s.error ?? "unknown error"}`,
          });
          return;
        }
        if (s.state === "idle") return;
      }
    } catch (err: unknown) {
      host.dispatch({
        type: "set-notice",
        text: `Sign-in failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  })();
}

function runChatGptLogin(host: SlashCommandHost): void {
  // Browser PKCE sign-in: the server owns the loopback listener and credential
  // store; the terminal opens the URL and offers the paste fallback while the
  // browser cannot reach the loopback callback.
  host.dispatch({ type: "set-notice", text: "Starting ChatGPT sign-in…" });
  void (async () => {
    const rpc = tuiConfigRpc();
    let overlayOpen = false;
    let openedUrl: string | undefined;
    let manualSubmitted = false;
    const closePasteOverlay = () => {
      if (overlayOpen) {
        overlayOpen = false;
        host.setTextOverlay(null);
      }
    };
    const showPasteOverlay = () => {
      if (overlayOpen || manualSubmitted) return;
      overlayOpen = true;
      host.setTextOverlay({
        title: "ChatGPT sign-in — paste the final redirect URL (Esc to cancel)",
        placeholder: "http://127.0.0.1:1455/auth/callback?code=…",
        onSubmit: (text) => {
          closePasteOverlay();
          manualSubmitted = true;
          void rpc.chatgptAuthSubmit(text).catch(() => undefined);
        },
        onCancel: () => {
          overlayOpen = false;
          host.setTextOverlay(null);
          void rpc.chatgptAuthCancel().catch(() => undefined);
        },
      });
    };
    const surface = (snapshot: { url?: string | undefined }) => {
      if (!snapshot.url || snapshot.url === openedUrl) return;
      openedUrl = snapshot.url;
      void openExternalUrl(snapshot.url);
      host.dispatch({
        type: "set-notice",
        text: "Complete sign-in in your browser — or paste the final redirect URL",
      });
      showPasteOverlay();
    };
    try {
      let snap = await rpc.chatgptAuthStart();
      surface(snap);
      if (snap.state === "error") {
        closePasteOverlay();
        host.dispatch({
          type: "set-notice",
          text: `ChatGPT sign-in failed: ${snap.error ?? "unknown error"}`,
        });
        return;
      }
      for (;;) {
        if (snap.state === "authorized") {
          closePasteOverlay();
          host.dispatch({
            type: "set-notice",
            text: "Signed in with ChatGPT — credential saved. Pick a model with /provider.",
          });
          return;
        }
        if (snap.state === "error") {
          closePasteOverlay();
          host.dispatch({
            type: "set-notice",
            text: `ChatGPT sign-in failed: ${snap.error ?? "unknown error"}`,
          });
          return;
        }
        if (snap.state === "idle") {
          closePasteOverlay();
          return;
        }
        await sleep(500);
        snap = await rpc.chatgptAuthStatus();
        surface(snap);
      }
    } catch (err: unknown) {
      closePasteOverlay();
      host.dispatch({
        type: "set-notice",
        text: `ChatGPT sign-in failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  })();
}

function runDeviceLogin(host: SlashCommandHost, providerId: string, label: string): void {
  // Device codes can be entered on any machine, so local and remote sessions
  // share one daemon-hosted flow — the browser opens on the user's machine.
  host.dispatch({ type: "set-notice", text: `Starting ${label} sign-in…` });
  void (async () => {
    try {
      const rpc = tuiConfigRpc();
      const snap = await rpc.deviceAuthStart(providerId);
      if (snap.state === "error") {
        host.dispatch({
          type: "set-notice",
          text: `Sign-in failed: ${snap.error ?? "unknown error"}`,
        });
        return;
      }
      if (snap.verificationUri) {
        void openExternalUrl(snap.verificationUri);
      }
      host.dispatch({
        type: "set-notice",
        text: `${label} sign-in: enter code ${snap.userCode ?? "?"} at ${snap.verificationUri ?? "the verification page"}`,
      });
      for (;;) {
        await sleep(1500);
        const s = await rpc.deviceAuthStatus(providerId);
        if (s.state === "authorized") {
          host.dispatch({
            type: "set-notice",
            text: `Signed in with ${label} — credential saved. Pick a model with /provider.`,
          });
          return;
        }
        if (s.state === "error") {
          host.dispatch({
            type: "set-notice",
            text: `Sign-in failed: ${s.error ?? "unknown error"}`,
          });
          return;
        }
        if (s.state === "idle") return;
      }
    } catch (err: unknown) {
      host.dispatch({
        type: "set-notice",
        text: `Sign-in failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  })();
}

function runKimiLogin(host: SlashCommandHost): void {
  runDeviceLogin(host, "kimi", "Kimi");
}

function runXaiLogin(host: SlashCommandHost): void {
  runDeviceLogin(host, "xai", "xAI");
}

export async function handleLogin(_result: Extract<CommandResult, { kind: "login" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  // Bare /login picks the subscription provider; the flows run in
  // the background and report through the notice surface.
  host.setSelectOverlay({
    title: "/login  (pick a subscription provider)",
    emptyText: "(no providers)",
    options: [
      {
        value: "copilot",
        label: "GitHub Copilot",
        description: "device-code sign-in",
      },
      {
        value: "chatgpt",
        label: "ChatGPT (OpenAI subscription)",
        description: "browser sign-in",
      },
      {
        value: "kimi",
        label: "Kimi Code (subscription)",
        description: "device-code sign-in",
      },
      {
        value: "xai",
        label: "xAI (SuperGrok / X Premium)",
        description: "device-code sign-in",
      },
    ],
    onPick: (value) => {
      host.setSelectOverlay(null);
      if (value === "chatgpt") runChatGptLogin(host);
      else if (value === "kimi") runKimiLogin(host);
      else if (value === "xai") runXaiLogin(host);
      else runCopilotLogin(host);
    },
  });
  return { kind: "done" };
}

export async function handleLogout(_result: Extract<CommandResult, { kind: "logout" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  // Remove the stored subscription credential; the rest of the
  // provider preset (model choices) survives. Truthful no-op when
  // never signed in.
  const runCopilotLogout = async () => {
    const removed = (await tuiConfigRpc().providerLogout("copilot")).removed;
    host.dispatch({
      type: "set-notice",
      text: removed ? t("Signed out of GitHub Copilot — credential removed from this machine") : t("No stored credential for GitHub Copilot"),
    });
  };
  // ChatGPT sign-out strips the preset key and deletes the stored
  // OAuth bundle (refresh token included) — the subscription is
  // fully detached, not just the current access token.
  const runChatGptLogout = async () => {
    const removed = (await tuiConfigRpc().providerLogout("openai")).removed;
    host.dispatch({
      type: "set-notice",
      text: removed ? t("Signed out of ChatGPT — credential removed from this machine") : t("No stored credential for ChatGPT"),
    });
  };
  const runKimiLogout = async () => {
    const removed = (await tuiConfigRpc().providerLogout("kimi")).removed;
    host.dispatch({
      type: "set-notice",
      text: removed ? t("Signed out of Kimi — credential removed from this machine") : t("No stored credential for Kimi"),
    });
  };
  const runXaiLogout = async () => {
    const removed = (await tuiConfigRpc().providerLogout("xai")).removed;
    host.dispatch({
      type: "set-notice",
      text: removed ? t("Signed out of xAI — credential removed from this machine") : t("No stored credential for xAI"),
    });
  };
  host.setSelectOverlay({
    title: "/logout  (pick a subscription provider)",
    emptyText: "(no providers)",
    options: [
      {
        value: "copilot",
        label: "GitHub Copilot",
        description: "remove device-flow credential",
      },
      {
        value: "chatgpt",
        label: "ChatGPT (OpenAI subscription)",
        description: "remove OAuth credential",
      },
      {
        value: "kimi",
        label: "Kimi Code (subscription)",
        description: "remove device-flow credential",
      },
      {
        value: "xai",
        label: "xAI (SuperGrok / X Premium)",
        description: "remove device-flow credential",
      },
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

export async function handleTrust(result: Extract<CommandResult, { kind: "trust" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  const notice = (text: string): void => host.dispatch({ type: "set-notice", text });
  const { meta } = host.session;
  try {
    const copy = projectTrustCopy();
    if (!(await meta.getProjectTrust()).resourcesPresent) {
      notice(copy.nothingToDecide);
      return { kind: "done" };
    }
    const grant = result.revoke !== true;
    await meta.setProjectTrust(grant);
    const done = projectTrustCopy();
    notice(grant ? done.trusted : done.declined);
    host.refreshTranscript();
  } catch (err: unknown) {
    notice(projectTrustFailedCopy(err));
  }
  return { kind: "done" };
}

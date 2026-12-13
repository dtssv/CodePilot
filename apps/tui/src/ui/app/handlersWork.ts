/**
 * Work-driving commands: goal/retry/compact/export/share and utilities. Split from commandHandlers.ts.
 */

import type { CommandResult } from "../commands.js";
import type { SlashCommandHost, SlashCommandOutcome } from "./slashTypes.js";
import { copyToClipboard } from "../clipboard.js";
import type { SessionController } from "../controller.js";
import { rowKeys } from "../state.js";
import { searchRows } from "../transcriptSearch.js";
import { exportSession, lastAssistantText, shareSessionViaGist } from "@codepilot/core";
import type { SessionPublic } from "@codepilot/core";
import { writeFile } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";

export async function handlePickGoal(
  result: Extract<CommandResult, { kind: "pick-goal" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  host.setTextOverlay({
    title: "/goal",
    placeholder: "Describe the long-running objective…",
    onSubmit: (objective) => {
      host.setTextOverlay(null);
      void host.runGoal(objective);
    },
  });
  return { kind: "done" };
}

export async function handleGoal(
  result: Extract<CommandResult, { kind: "goal" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  await host.runGoal(result.objective);
  return { kind: "done" };
}

export async function handleRetry(
  result: Extract<CommandResult, { kind: "retry" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  const last = [...host.state.rows].reverse().find((r) => r.kind === "user");
  if (last?.kind !== "user" || last.text.trim() === "") {
    host.dispatch({ type: "set-notice", text: "Nothing to retry yet." });
    return { kind: "done" };
  }
  // Prefer resume (no new user bubble). Never fall back to re-sending
  // when the transcript still ends in an error — that duplicates the
  // user message (same bug the web Retry path had).
  const s = host.session as unknown as {
    lifecycle?: {
      canResumeInterrupted?: () => boolean;
      resumeInterrupted?: () => Promise<"started" | "queued" | "noop">;
      canResumeLastTurn?: () => boolean;
      resumeLastTurn?: () => Promise<"started" | "queued" | "noop">;
    };
  };
  const tail = host.state.rows[host.state.rows.length - 1];
  const canResumeInterrupted =
    typeof s.lifecycle?.resumeInterrupted === "function" &&
    typeof s.lifecycle?.canResumeInterrupted === "function" &&
    s.lifecycle.canResumeInterrupted();
  if (canResumeInterrupted) {
    host.dispatch({ type: "set-busy", busy: true });
    host.dispatch({ type: "set-status", status: "thinking" });
    try {
      const r = await s.lifecycle!.resumeInterrupted!();
      if (r !== "noop") return { kind: "done" };
    } catch {
      host.dispatch({
        type: "set-notice",
        text: "Could not resume the interrupted turn.",
      });
      return { kind: "done" };
    }
  }
  if (
    typeof s.lifecycle?.resumeLastTurn === "function" &&
    (typeof s.lifecycle?.canResumeLastTurn !== "function" || s.lifecycle.canResumeLastTurn())
  ) {
    host.dispatch({ type: "set-busy", busy: true });
    host.dispatch({ type: "set-status", status: "thinking" });
    try {
      const r = await s.lifecycle.resumeLastTurn();
      if (r !== "noop") return { kind: "done" };
    } catch {
      host.dispatch({
        type: "set-notice",
        text: "Could not resume the last turn.",
      });
      return { kind: "done" };
    }
  }
  if (tail?.kind === "error") {
    host.dispatch({
      type: "set-notice",
      text: "Resume unavailable for this error. Send a new message to continue.",
    });
    return { kind: "done" };
  }
  return { kind: "prompt", text: last.text };
}

export async function handleCompact(
  result: Extract<CommandResult, { kind: "compact" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  // Manual compaction, same task. An optional focus tells the
  // summariser what to preserve this run.
  const focus = result.focus;
  host.dispatch({
    type: "set-notice",
    text: focus
      ? `Compacting conversation (focus: ${focus})…`
      : "Compacting conversation…",
  });
  try {
    await host.session.compaction.compact(focus);
    host.dispatch({ type: "set-notice", text: "Compacted." });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Compaction failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { kind: "done" };
}

export async function handleExport(
  result: Extract<CommandResult, { kind: "export" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  try {
    const body = await exportSession(host.session.id, result.format);
    const ext =
      result.format === "markdown"
        ? "md"
        : result.format === "jsonl"
          ? "jsonl"
          : result.format === "html"
            ? "html"
            : "invocations.jsonl";
    const dest = resolvePath(
      host.cwd,
      result.outPath ?? `codepilot-session-${host.session.id}.${ext}`,
    );
    await writeFile(dest, body, "utf-8");
    host.dispatch({ type: "set-notice", text: `Exported ${result.format} → ${dest}` });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Export failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { kind: "done" };
}

export async function handleShare(
  result: Extract<CommandResult, { kind: "share" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  host.dispatch({ type: "set-notice", text: "Sharing session as a secret gist…" });
  void shareSessionViaGist(host.session.id)
    .then((share) => {
      if (share.ok) {
        host.dispatch({
          type: "set-notice",
          text: `Shared — anyone with this link can read the transcript: ${share.gistUrl}`,
        });
      } else if (share.reason !== "aborted") {
        host.dispatch({ type: "set-notice", text: `Share failed: ${share.detail}` });
      }
    })
    .catch((err: unknown) => {
      host.dispatch({
        type: "set-notice",
        text: `Share failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    });
  return { kind: "done" };
}

export async function handleCopy(
  result: Extract<CommandResult, { kind: "copy" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  const text = lastAssistantText(host.session.history.getEvents());
  if (!text) {
    host.dispatch({ type: "set-notice", text: "No assistant reply to copy yet" });
    return { kind: "done" };
  }
  const how = copyToClipboard(text);
  host.dispatch({
    type: "set-notice",
    text:
      how === "failed"
        ? "No clipboard helper found — select and copy by hand"
        : `Copied ${text.length} chars to the clipboard${how === "osc52" ? " (via OSC 52)" : ""}`,
  });
  return { kind: "done" };
}

export async function handleFind(
  result: Extract<CommandResult, { kind: "find" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  const runFind = (query: string): void => {
    const rows = host.state.rows;
    const matches = searchRows(rows, rowKeys(rows), query);
    if (matches.length === 0) {
      host.dispatch({ type: "set-notice", text: `No matches for "${query}"` });
      return;
    }
    // Repeat searches with the same query step to the next older
    // match, wrapping back to the newest at the bottom.
    const prev = host.findStateRef.current;
    let pos = matches.length - 1;
    if (prev && prev.query === query) {
      const cur = matches.findIndex((m) => m.key === prev.key);
      pos = cur > 0 ? cur - 1 : matches.length - 1;
    }
    const match = matches[pos]!;
    host.findStateRef.current = { query, key: match.key };
    host.jumpToEntry(match.key);
    const ordinal = matches.length - pos;
    host.dispatch({
      type: "set-notice",
      text: `[${ordinal}/${matches.length}] ${match.snippet}${matches.length > 1 ? " — /find again for the next older match" : ""}`,
    });
  };
  if (result.query) {
    runFind(result.query);
  } else {
    host.setTextOverlay({
      title: "Find in transcript",
      placeholder: "search text…",
      onSubmit: (text) => {
        host.setTextOverlay(null);
        if (text.trim()) runFind(text.trim());
      },
    });
  }
  return { kind: "done" };
}

export async function handleInit(
  result: Extract<CommandResult, { kind: "init" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  try {
    const { initProjectGuidance } = await import("@codepilot/core");
    const r = await initProjectGuidance(host.cwd, { force: result.force });
    host.dispatch({
      type: "set-notice",
      text: r.skipped
        ? `Already exists: ${r.path} (pass --force to overwrite)`
        : `Wrote ${r.path} — review and commit so future sessions inherit it.`,
    });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: err instanceof Error ? err.message : String(err),
    });
  }
  return { kind: "done" };
}

export async function handleRemoteQr(
  result: Extract<CommandResult, { kind: "remote-qr" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  try {
    const { mintRemotePairing } = await import("@codepilot/core");
    let serveUrl =
      process.env.CODEPILOT_SERVE_URL ?? "http://127.0.0.1:18765";
    try {
      const { readLiveServeInfo } = await import("@codepilot/protocol/serve-info");
      const live = await readLiveServeInfo();
      if (live?.host && live.port) {
        serveUrl = `http://${live.host}:${live.port}`;
      }
    } catch {
      /* optional: use default / env */
    }
    const minted = await mintRemotePairing({
      serveUrl,
      cwd: host.cwd,
      sessionId: host.session.id,
    });
    host.dispatch({
      type: "set-notice",
      text:
        `One-time remote QR (expires soon, single use):\n` +
        `${minted.qrPayload}\n` +
        `Code: ${minted.code}\n` +
        `Open on phone once. Do not screenshot/share; revoke via Extensions if leaked.`,
    });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: err instanceof Error ? err.message : String(err),
    });
  }
  return { kind: "done" };
}

export async function handleOpenWeb(
  result: Extract<CommandResult, { kind: "open-web" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  try {
    const [{ readLiveServeInfo }, agentApp] = await Promise.all([
      import("@codepilot/protocol/serve-info"),
      import("@codepilot/protocol/agent-app"),
    ]);
    const { webPageUrl, openBrowser, detectWebRoot } = agentApp;

    // 1) A serve is already live (the default attached TUI, or one we
    //    started earlier): just point the browser at it. The browser
    //    and TUI share the same server host.session.
    const live = await readLiveServeInfo();
    if (live) {
      openBrowser(webPageUrl(live.host, live.port, live.token || undefined));
      host.dispatch({
        type: "set-notice",
        text: `Opening the web UI (${live.host}:${live.port}) — it shares this session.`,
      });
      return { kind: "done" };
    }

    // 2) In-process (--local) engine: no serve exists. Start one in
    //    this process (serving the SPA), advertise it via serve.json,
    //    then promote this TUI to a remote client that resumes the
    //    SAME host.session id — so the TUI and the browser follow one live
    //    host.session on the new serve.
    if (host.controller.kind !== "core") {
      host.dispatch({
        type: "set-notice",
        text: "Cannot open the web UI from this backend (no serve and not an in-process engine).",
      });
      return { kind: "done" };
    }
    const [{ startWebSocketServer }, { writeServeInfo }] =
      await Promise.all([
        import("@codepilot/protocol/ws"),
        import("@codepilot/protocol/serve-info"),
      ]);
    const webRoot = detectWebRoot();
    const handle = await startWebSocketServer({
      host: "127.0.0.1",
      port: 18765,
      staticRoot: webRoot,
      defaultCwd: host.cwd,
    });
    const version = host.controller.core.CORE_VERSION ?? "0.0.0";
    await writeServeInfo({
      url: handle.url,
      token: handle.token ?? "",
      pid: process.pid,
      host: handle.host,
      port: handle.port,
      startedAt: new Date().toISOString(),
      version,
    });
    host.webServerRef.current = handle;

    // Re-attach this TUI as a remote client resuming the current
    // host.session id, and swap the host.controller so later commands use the
    // serve too.
    const { RemoteSession } = await import("../../remoteSession.js");
    const remote = await RemoteSession.connect({
      url: handle.url,
      token: handle.token || undefined,
      cwd: host.cwd,
      sessionId: host.session.id,
      onPermissionRequest: (req) => host.permissionBridge.waitDecision(req),
      onAskUser: (req) => host.questionBridge.waitAnswers(req),
      onPromptResolved: (kind, requestId) =>
        kind === "permission"
          ? host.permissionBridge.dismiss(requestId)
          : host.questionBridge.dismiss(requestId),
    });
    const prev = host.session;
    let current = remote;
    const nextController: SessionController = {
      kind: "remote",
      cwd: host.cwd,
      listSessions: () => current.listSessions(),
      openSession: async (id: string) => {
        current = await current.reopen(id);
        return current as unknown as SessionPublic;
      },
      renameSession: (id: string, name: string) => current.renameSession(id, name),
      deleteSession: (id: string) => current.deleteSession(id),
      setSessionPinned: (id: string, pinned: boolean) => current.setSessionPinned(id, pinned),
      setSessionArchived: (id: string, archived: boolean) => current.setSessionArchived(id, archived),
    };
    host.dispatch({ type: "clear" });
    host.setController(nextController);
    host.setSession(remote as unknown as SessionPublic);
    host.dispatch({
      type: "init",
      sessionId: remote.id,
      cwd: remote.getCwd(),
      model: remote.models.getModel(),
      permissionMode: host.state.permissionMode,
      agentMode: remote.modes.getAgentMode(),
    });
    openBrowser(webPageUrl(handle.host, handle.port, handle.token || undefined));
    host.dispatch({
      type: "set-notice",
      text: `Started a local web server (${handle.host}:${handle.port}) and opened the browser — it shares this session.`,
    });
    // The old in-process host.session object is superseded by the serve's
    // live instance (same id, resumed from JSONL); release it.
    void prev.lifecycle.dispose().catch(() => undefined);
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `/web failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { kind: "done" };
}

export async function handleScheduleList(
  result: Extract<CommandResult, { kind: "schedule-list" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  try {
    const { listScheduledTasks } = await import("@codepilot/core");
    const tasks = await listScheduledTasks();
    if (tasks.length === 0) {
      host.dispatch({
        type: "set-notice",
        text: "No scheduled/idle tasks. Add via Settings → Schedule or connectors UI.",
      });
    } else {
      const lines = tasks.map(
        (t) =>
          `${t.enabled ? "●" : "○"} ${t.id} [${t.kind}] ${t.title}` +
          (t.lastStatus ? ` last=${t.lastStatus}` : ""),
      );
      host.dispatch({ type: "set-notice", text: lines.join("\n") });
    }
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: err instanceof Error ? err.message : String(err),
    });
  }
  return { kind: "done" };
}

export async function handleGcArtifacts(
  result: Extract<CommandResult, { kind: "gc-artifacts" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  try {
    const { gcProjectArtifacts } = await import("@codepilot/core");
    const res = await gcProjectArtifacts(host.cwd);
    const kb = (res.bytesReclaimed / 1024).toFixed(1);
    host.dispatch({
      type: "set-notice",
      text:
        res.removed.length === 0
          ? `Artifacts: nothing to reclaim (${res.scanned} on disk, ${res.referenced} referenced).`
          : `Reclaimed ${res.removed.length} artifact${res.removed.length === 1 ? "" : "s"} (${kb} KB); ${res.referenced} still referenced.`,
    });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: err instanceof Error ? err.message : String(err),
    });
  }
  return { kind: "done" };
}

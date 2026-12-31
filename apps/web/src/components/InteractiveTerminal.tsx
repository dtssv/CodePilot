/**
 * Interactive PTY terminal (xterm.js) backed by protocol terminal/* RPCs.
 */

import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useRef, useState } from "react";
import "@xterm/xterm/css/xterm.css";

import { t } from "../i18n.js";
import type { CodepilotClient } from "../protocol/client.js";
import { describeError } from "../protocol/client.js";

type ShellInfo = { id: string; path: string; label: string };
type HostPlatform = "darwin" | "linux" | "win32" | "other";

/** A PTY survives UI unmounts (tab switches, panel closes): the server keeps
 * it alive for the connection, and a bounded client-side buffer restores the
 * recent screen when the terminal is shown again. */
type TerminalSession = {
  id: string;
  shell: string;
  cwd: string;
  output: string;
  running: boolean;
};

const OUTPUT_BUFFER_MAX = 256 * 1024;
const sessionsByClient = new WeakMap<CodepilotClient, Map<string, TerminalSession>>();

function sessionsFor(client: CodepilotClient): Map<string, TerminalSession> {
  let map = sessionsByClient.get(client);
  if (!map) {
    map = new Map();
    sessionsByClient.set(client, map);
  }
  return map;
}

function appendSessionOutput(session: TerminalSession, data: string): void {
  const next = session.output + data;
  session.output = next.length > OUTPUT_BUFFER_MAX ? next.slice(-OUTPUT_BUFFER_MAX) : next;
}

function platformLabel(platform: HostPlatform): string {
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  if (platform === "win32") return "Windows";
  return platform;
}

export function InteractiveTerminal({
  client,
  cwd,
  connected,
  autoStart = true,
}: {
  client: CodepilotClient;
  cwd: string;
  connected: boolean;
  autoStart?: boolean;
}): React.ReactElement {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const termIdRef = useRef<string | null>(null);
  const startingRef = useRef(false);
  const autoStartedRef = useRef(false);
  const [shells, setShells] = useState<ShellInfo[]>([]);
  const [platform, setPlatform] = useState<HostPlatform>("other");
  const [shellId, setShellId] = useState("");
  const [status, setStatus] = useState<"idle" | "starting" | "running" | "exited">("idle");
  const [error, setError] = useState<string | undefined>();
  const [shellPath, setShellPath] = useState<string>("");

  const installHandlers = useCallback(() => {
    client.setTerminalHandlers({
      onData: (p) => {
        const session = [...sessionsFor(client).values()].find((s) => s.id === p.terminalId);
        if (session) appendSessionOutput(session, p.data);
        if (p.terminalId !== termIdRef.current) return;
        termRef.current?.write(p.data);
      },
      onExit: (p) => {
        const session = [...sessionsFor(client).values()].find((s) => s.id === p.terminalId);
        if (session) session.running = false;
        if (p.terminalId !== termIdRef.current) return;
        termRef.current?.writeln(`\r\n[process exited: ${p.exitCode}]`);
        setStatus("exited");
        termIdRef.current = null;
      },
    });
  }, [client]);

  const detachTerm = useCallback(() => {
    // Dispose the local renderer only; the PTY keeps running on the server.
    termRef.current?.dispose();
    termRef.current = null;
    fitRef.current = null;
    termIdRef.current = null;
  }, []);

  const disposeTerm = useCallback(() => {
    const id = termIdRef.current;
    termIdRef.current = null;
    if (id) {
      const map = sessionsFor(client);
      for (const [key, session] of map) {
        if (session.id === id) map.delete(key);
      }
      void client.closeTerminal(id).catch(() => {});
    }
    termRef.current?.dispose();
    termRef.current = null;
    fitRef.current = null;
  }, [client]);

  useEffect(() => {
    if (!connected) return;
    void client
      .listTerminalShells()
      .then((r) => {
        setPlatform(r.platform);
        setShells(r.shells);
        setShellId((prev) => prev || r.shells[0]?.id || "");
      })
      .catch((err) => setError(describeError(err)));
  }, [client, connected]);

  useEffect(() => {
    return () => {
      // Keep PTYs and the data handler alive across unmounts; explicit Close
      // (or connection teardown) is what terminates them.
      detachTerm();
    };
  }, [detachTerm]);

  const fitAndResize = useCallback(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    const id = termIdRef.current;
    if (!term || !fit) return;
    try {
      fit.fit();
    } catch {
      /* ignore */
    }
    if (id) {
      void client.resizeTerminal(id, term.cols, term.rows).catch(() => {});
    }
  }, [client]);

  const start = useCallback(async () => {
    if (!connected || !hostRef.current || startingRef.current) return;
    startingRef.current = true;
    setError(undefined);
    setStatus("starting");
    disposeTerm();

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      lineHeight: 1.2,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
      theme: {
        background: "#0d1117",
        foreground: "#e6edf3",
        cursor: "#e6edf3",
        selectionBackground: "#264f78",
      },
      allowProposedApi: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(hostRef.current);
    fit.fit();
    termRef.current = term;
    fitRef.current = fit;
    installHandlers();

    const map = sessionsFor(client);
    const key = cwd || ".";
    try {
      const existing = map.get(key);
      if (existing?.running) {
        try {
          // Proves the PTY is still alive on the server; unknown ids reject.
          await client.writeTerminal(existing.id, "");
          termIdRef.current = existing.id;
          setShellPath(existing.shell);
          if (existing.output) term.write(existing.output);
          setStatus("running");
          term.onData((data) => {
            const id = termIdRef.current;
            if (!id) return;
            void client.writeTerminal(id, data).catch((err) => {
              setError(describeError(err));
            });
          });
          requestAnimationFrame(() => {
            fitAndResize();
            term.focus();
          });
          return;
        } catch {
          map.delete(key);
        }
      }
      const shell = shells.find((s) => s.id === shellId);
      const opened = await client.openTerminal({
        shell: shell?.path ?? (shellId || undefined),
        cwd: cwd || undefined,
        cols: Math.max(term.cols, 40),
        rows: Math.max(term.rows, 12),
      });
      termIdRef.current = opened.terminalId;
      map.set(key, { id: opened.terminalId, shell: opened.shell, cwd: key, output: "", running: true });
      setShellPath(opened.shell);
      setStatus("running");
      term.onData((data) => {
        const id = termIdRef.current;
        if (!id) return;
        void client.writeTerminal(id, data).catch((err) => {
          setError(describeError(err));
        });
      });
      requestAnimationFrame(() => {
        fitAndResize();
        term.focus();
      });
    } catch (err) {
      setError(describeError(err));
      setStatus("idle");
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    } finally {
      startingRef.current = false;
    }
  }, [client, connected, cwd, disposeTerm, fitAndResize, installHandlers, shellId, shells]);

  useEffect(() => {
    if (!autoStart || !connected || !shellId || shells.length === 0) return;
    if (autoStartedRef.current || status !== "idle") return;
    autoStartedRef.current = true;
    const timer = window.setTimeout(() => void start(), 80);
    return () => window.clearTimeout(timer);
  }, [autoStart, connected, shellId, shells.length, start, status]);

  useEffect(() => {
    if (!hostRef.current) return;
    const ro = new ResizeObserver(() => fitAndResize());
    ro.observe(hostRef.current);
    return () => ro.disconnect();
  }, [fitAndResize]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#0d1117]">
      <TerminalToolbar
        platform={platform}
        shells={shells}
        shellId={shellId}
        status={status}
        shellPath={shellPath}
        connected={connected}
        onShellChange={setShellId}
        onStart={() => void start()}
        onClose={() => {
          disposeTerm();
          setStatus("idle");
        }}
      />
      {error && <div className="shrink-0 border-b border-red-500/30 bg-red-950/40 px-3 py-1.5 text-[11px] text-red-300">{error}</div>}
      <div ref={hostRef} className="min-h-0 flex-1 px-2 py-1" />
    </div>
  );
}

function TerminalToolbar({
  platform,
  shells,
  shellId,
  status,
  shellPath,
  connected,
  onShellChange,
  onStart,
  onClose,
}: {
  platform: HostPlatform;
  shells: ShellInfo[];
  shellId: string;
  status: "idle" | "starting" | "running" | "exited";
  shellPath: string;
  connected: boolean;
  onShellChange(id: string): void;
  onStart(): void;
  onClose(): void;
}): React.ReactElement {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-white/10 bg-[#161b22] px-3 py-1.5">
      <span className="rounded-sm bg-white/10 px-1.5 py-0.5 text-[11px] font-medium uppercase tracking-wide text-white/70">{platformLabel(platform)}</span>
      <select
        className="cp-input max-w-[12rem] border-white/10 bg-[#0d1117] py-0.5 text-[11px] text-[#e6edf3]"
        value={shellId}
        disabled={status === "running" || status === "starting"}
        onChange={(e) => onShellChange(e.target.value)}
        aria-label={t("Shell")}
      >
        {shells.map((s) => (
          <option key={s.id} value={s.id}>
            {s.label}
          </option>
        ))}
        {shells.length === 0 && <option value="">{t("No shell found")}</option>}
      </select>
      {status === "running" || status === "starting" ? (
        <button type="button" className="rounded-sm px-2 py-0.5 text-[11px] text-white/70 hover:bg-white/10 hover:text-white" onClick={onClose}>
          {t("Close")}
        </button>
      ) : (
        <button
          type="button"
          className="rounded-sm bg-[var(--color-accent)] px-2 py-0.5 text-[11px] text-white disabled:opacity-40"
          disabled={!connected || !shellId}
          onClick={onStart}
        >
          {status === "exited" ? t("Restart") : t("Open")}
        </button>
      )}
      {shellPath && (
        <span className="truncate font-mono text-[11px] text-white/40" title={shellPath}>
          {shellPath}
        </span>
      )}
      <span className="ml-auto text-[11px] text-white/40">
        {status === "running"
          ? t("Interactive — Tab completes in the shell")
          : status === "starting"
            ? t("Starting…")
            : status === "exited"
              ? t("Exited")
              : t("Click Open to start")}
      </span>
    </div>
  );
}

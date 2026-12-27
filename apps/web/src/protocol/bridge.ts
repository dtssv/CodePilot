// Host bridge: lets the same UI run inside an IDE webview. The extension
// spawns `codepilot serve` and relays raw protocol lines over the webview
// message channel. VSCode uses `acquireVsCodeApi`; IntelliJ (JCEF) injects
// `window.__codepilotHostPost`/`__codepilotReceive` after load, so messages to
// the IDE queue until the channel exists.

import type { AgentMode } from "@codepilot/core";
import type { RpcTransport } from "@codepilot/protocol/rpc";
import type { TransportOpener } from "./client.js";

export type HostKind = "vscode" | "idea";

/** UI prefs shared across webviews of the *same* client (Settings ≠ chat).
 * Never written to ~/.codepilot. */
export type HostUiPrefs = {
  /** light | dark | system (follow IDE / OS). */
  theme?: "light" | "dark" | "system";
  /** Named palette id (e.g. "default", "nord"). */
  themeName?: string;
  locale?: string;
  /** VS Code chat dock: left | right | top | bottom. */
  panelPosition?: "left" | "right" | "top" | "bottom";
  /** Last-used model sticky across webviews / reloads. */
  endpoint?: { providerId: string; model: string; cwd?: string };
};

export type HostToUi =
  | { type: "rpc"; line: string }
  | {
      type: "host/init";
      cwd: string;
      /** All IDE workspace folders (multi-root). When set, the UI seeds these
       * as switchable workspaces; `cwd` is the active one. */
      folders?: string[];
      theme?: "light" | "dark";
      locale?: string;
      surface?: HostKind;
      /** Extension-persisted prefs (survives dual-webview localStorage split). */
      prefs?: HostUiPrefs;
    }
  | {
      type: "host/engine";
      state: "starting" | "ready" | "stopped";
      error?: string;
    }
  | { type: "host/theme"; theme: "light" | "dark" }
  /** Push prefs from another webview / extension globalState. */
  | { type: "host/prefs"; prefs: HostUiPrefs }
  | {
      type: "host/prompt";
      text?: string;
      send?: boolean;
      /** Structured refs (same chip form as @file). */
      refs?: Array<{ path: string; startLine?: number; endLine?: number }>;
    }
  | { type: "host/command"; name: "new" | "cancel" }
  | { type: "host/command"; name: "mode"; mode: AgentMode }
  /** Host asks the UI to open its Settings surface, optionally on [section]. */
  | { type: "host/openSettings"; section?: string };

export type UiToHost =
  | { type: "rpc"; line: string }
  | { type: "ready" }
  | { type: "restart" }
  | { type: "openFile"; path: string; line?: number }
  /** Ask the IDE host to open a before↔after diff for this edit/write tool call. */
  | { type: "openDiff"; toolCallId: string }
  /** Insert code at the host editor's caret (or replace its selection). The
   * host writes the active editor — this never touches disk, so it carries no
   * apply/write semantics; the user still edits and saves as usual. */
  | { type: "insertText"; text: string }
  /** Tell the IDE host which workspace folder is active (multi-root pick). */
  | { type: "setCwd"; cwd: string }
  /** Ask the IDE to expand/focus this chat panel before showing in-panel settings. */
  | { type: "openSettings"; section?: string }
  /** Settings sheet closed — host may restore the prior IDE layout. */
  | { type: "closeSettings" }
  /** Persist + broadcast UI prefs to sibling IDE webviews. */
  | { type: "prefs/set"; prefs: HostUiPrefs };

declare global {
  interface Window {
    acquireVsCodeApi?: () => { postMessage(msg: unknown): void };
    __codepilotHostPost?: (json: string) => void;
    __codepilotReceive?: (json: string) => void;
    __codepilotHost?: {
      kind?: HostKind;
      theme?: "light" | "dark";
      locale?: string;
      /** When `settings`, the page opens the settings sheet immediately. */
      view?: "chat" | "settings";
    };
  }
}

type Listener = (msg: HostToUi) => void;

export class HostBridge {
  private readonly listeners = new Set<Listener>();
  private readonly outbox: UiToHost[] = [];
  private readonly vscode: { postMessage(msg: unknown): void } | null;

  constructor(readonly kind: HostKind) {
    this.vscode = kind === "vscode" && window.acquireVsCodeApi ? window.acquireVsCodeApi() : null;
    if (kind === "vscode") {
      window.addEventListener("message", (ev: MessageEvent) => this.deliver(ev.data));
    } else {
      window.__codepilotReceive = (json: string) => {
        try {
          this.deliver(JSON.parse(json));
        } catch {
          /* malformed host message */
        }
      };
    }
  }

  post(msg: UiToHost): void {
    if (this.vscode) {
      this.vscode.postMessage(msg);
      return;
    }
    const send = window.__codepilotHostPost;
    if (!send) {
      this.outbox.push(msg);
      this.waitForIdeaChannel();
      return;
    }
    this.flush(send);
    send(JSON.stringify(msg));
  }

  on(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private deliver(data: unknown): void {
    if (!data || typeof data !== "object" || typeof (data as { type?: unknown }).type !== "string") return;
    for (const l of [...this.listeners]) l(data as HostToUi);
  }

  private polling = false;
  private waitForIdeaChannel(): void {
    if (this.polling) return;
    this.polling = true;
    const tick = (): void => {
      const send = window.__codepilotHostPost;
      if (send) {
        this.polling = false;
        this.flush(send);
        return;
      }
      setTimeout(tick, 50);
    };
    setTimeout(tick, 50);
  }

  private flush(send: (json: string) => void): void {
    while (this.outbox.length > 0) send(JSON.stringify(this.outbox.shift()));
  }
}

/** Which IDE (if any) is hosting this page. */
export function detectHostKind(): HostKind | null {
  if (typeof window === "undefined") return null;
  if (typeof window.acquireVsCodeApi === "function") return "vscode";
  const preset = window.__codepilotHost?.kind;
  if (preset === "idea" || preset === "vscode") return preset;
  try {
    const host = new URLSearchParams(window.location.search).get("host");
    if (host === "idea" || host === "vscode") return host;
  } catch {
    /* no location */
  }
  if (typeof window.__codepilotHostPost === "function") return "idea";
  return null;
}

/**
 * `RpcTransport` over the host bridge. One instance per engine lifetime: it
 * ends when the host reports the engine stopped, which the client treats like
 * a dropped socket (and reconnects through a fresh transport).
 */
export class BridgeTransport implements RpcTransport {
  private readonly queue: string[] = [];
  private waiter: ((line: string | null) => void) | null = null;
  private ended = false;
  private readonly off: () => void;
  private readonly closeListeners = new Set<() => void>();

  constructor(private readonly bridge: HostBridge) {
    this.off = bridge.on((msg) => {
      if (msg.type === "rpc") this.push(msg.line);
      else if (msg.type === "host/engine" && msg.state === "stopped") this.end();
    });
  }

  onClose(listener: () => void): void {
    this.closeListeners.add(listener);
  }

  write(line: string): void {
    if (this.ended) throw new Error("engine stopped");
    this.bridge.post({
      type: "rpc",
      line: line.endsWith("\n") ? line.slice(0, -1) : line,
    });
  }

  readLine(): Promise<string | null> {
    const next = this.queue.shift();
    if (next !== undefined) return Promise.resolve(next);
    if (this.ended) return Promise.resolve(null);
    if (this.waiter) return Promise.reject(new Error("readLine re-entered"));
    return new Promise<string | null>((resolve) => {
      this.waiter = resolve;
    });
  }

  close(): void {
    this.end();
  }

  private push(text: string): void {
    for (const line of text.split("\n")) {
      if (line.trim() !== "") this.queue.push(line);
    }
    if (!this.waiter) return;
    const next = this.queue.shift();
    if (next === undefined) return;
    const w = this.waiter;
    this.waiter = null;
    w(next);
  }

  private end(): void {
    if (this.ended) return;
    this.ended = true;
    this.off();
    if (this.waiter && this.queue.length === 0) {
      const w = this.waiter;
      this.waiter = null;
      w(null);
    }
    for (const l of this.closeListeners) l();
  }
}

/** Transport opener for `CodepilotClient.connectTransport`. */
export function bridgeOpener(bridge: HostBridge): TransportOpener {
  return async () => {
    const ready = waitForEngine(bridge);
    bridge.post({ type: "ready" });
    await ready;
    const transport = new BridgeTransport(bridge);
    return {
      transport,
      close: () => transport.close(),
      onClose: (l) => transport.onClose(l),
    };
  };
}

/**
 * Resolve once the host reports a running engine. If it is already up the
 * host answers `ready` to the UI's `ready` message.
 */
export function waitForEngine(bridge: HostBridge, timeoutMs = 30_000): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error("the CodePilot engine did not start — check the CodePilot output log"));
    }, timeoutMs);
    const off = bridge.on((msg) => {
      if (msg.type !== "host/engine") return;
      if (msg.state === "ready") {
        clearTimeout(timer);
        off();
        resolve();
      } else if (msg.state === "stopped") {
        clearTimeout(timer);
        off();
        reject(new Error(msg.error ?? "the CodePilot engine stopped"));
      }
    });
  });
}

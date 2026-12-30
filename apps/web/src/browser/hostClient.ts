// Client side of the browser-host reverse channel. The desktop browser panel
// calls attachBrowserHost when it can offer visible tabs for a session; the
// daemon from then on drives those tabs through `browserHost/command` reverse
// requests. Host events flow back as notifications so the daemon's generation
// bookkeeping stays exact. Pure plumbing: no policy lives here — the daemon
// decides what may happen before a command is ever sent.

import { createBrowserHost, type BrowserHost, type WebviewLike } from "./host.js";

export interface HostClientTransport {
  request(method: string, params: unknown): Promise<unknown>;
  notify(method: string, params: unknown): void;
}

interface LiveAttachment {
  sessionId: string;
  attachmentId: string;
  host: BrowserHost;
}

const attachments = new Map<string, LiveAttachment>();

export interface BrowserHostAttachment {
  attachmentId: string;
  sessionId: string;
  host: BrowserHost;
  /** Drop the registration locally. The daemon additionally detaches every
   * attachment when this connection dies, so teardown never leaks. */
  detach(): void;
}

let nextAttachmentSeq = 0;

/** Offer this client's webview surface as the session's controlled browser.
 * Resolves once the daemon accepted the attach; rejects when it refuses
 * (non-desktop surface, foreign session, remote connection). */
export async function attachBrowserHost(transport: HostClientTransport, sessionId: string, webviewFactory: () => WebviewLike): Promise<BrowserHostAttachment> {
  const attachmentId = `bh-${Date.now().toString(36)}-${++nextAttachmentSeq}`;
  // The CDP bridge exists only inside the desktop app's preload — plain
  // browsers and test doubles simply capture no network events, which the
  // backend reports honestly through its capabilities.
  const desktop = typeof window !== "undefined" ? window.codepilotDesktop : undefined;
  const cdpBridge =
    desktop?.cdpAttach && desktop.cdpCommand && desktop.onCdpEvent
      ? {
          attach: (id: number) => desktop.cdpAttach!(id),
          command: (id: number, method: string, params?: Record<string, unknown>) => desktop.cdpCommand!(id, method, params),
          onEvent: (handler: (id: number, method: string, params: unknown) => void) => desktop.onCdpEvent!(handler),
        }
      : undefined;
  const downloadBridge =
    desktop?.browserDownloadsConfigure && desktop.onBrowserDownloadEvent
      ? {
          configure: (dir: string) => desktop.browserDownloadsConfigure!(dir),
          onEvent: (handler: (id: number, entry: unknown) => void) => {
            desktop.onBrowserDownloadEvent!(handler);
          },
        }
      : undefined;
  const fileBridge =
    desktop?.browserUploadProbeFiles && desktop.browserUploadStageFile
      ? {
          probeFiles: (paths: string[]) => desktop.browserUploadProbeFiles!(paths),
          stageFile: (name: string, bytesBase64: string) =>
            desktop.browserUploadStageFile!(name, bytesBase64).then((p) => {
              if (typeof p !== "string" || p.length === 0) throw new Error("upload staging failed on the desktop host");
              return p;
            }),
          readFileBytes: (path: string) => (desktop.browserReadFileBytes ? desktop.browserReadFileBytes(path) : Promise.resolve(null)),
        }
      : undefined;
  const captureBridge = desktop?.browserCaptureGuest
    ? {
        capturePage: (id: number) => desktop.browserCaptureGuest!(id),
      }
    : undefined;
  const host = createBrowserHost({
    webviewFactory,
    ...(cdpBridge ? { cdpBridge } : {}),
    ...(captureBridge ? { captureBridge } : {}),
    ...(downloadBridge ? { downloadBridge } : {}),
    ...(fileBridge ? { fileBridge } : {}),
    pushEvent: (event) => {
      transport.notify("browserHost/event", { sessionId, attachmentId, event });
    },
  });
  await transport.request("browserHost/attach", {
    sessionId,
    surface: "desktop",
    attachmentId,
  });
  const live: LiveAttachment = { sessionId, attachmentId, host };
  attachments.set(attachmentId, live);
  return {
    attachmentId,
    sessionId,
    host,
    detach: () => {
      attachments.delete(attachmentId);
      if (![...attachments.values()].some((entry) => entry.sessionId === sessionId)) {
        setAgentActive(sessionId, false);
      }
    },
  };
}

/** Route a daemon reverse command to the owning host. Throws for unknown
 * attachments — the daemon treats that as a dead browser and surfaces a
 * proper backend error instead of silently losing the operation. */
export async function executeBrowserHostCommand(params: { attachmentId?: string; command?: Record<string, unknown> }): Promise<unknown> {
  const live = params.attachmentId ? attachments.get(params.attachmentId) : undefined;
  if (!live) throw new Error(`unknown browser host attachment: ${params.attachmentId ?? "(missing)"}`);
  if (!params.command) throw new Error("browserHost/command without command");
  setAgentActive(live.sessionId, true);
  try {
    return await live.host.execute(params.command);
  } finally {
    if (params.command.kind === "closeBackend") setAgentActive(live.sessionId, false);
  }
}

/** Test seam: drop every registration without touching the daemon. */
export function resetBrowserHostAttachments(): void {
  attachments.clear();
  agentActiveListeners.clear();
  activeSessions.clear();
}

// --- agent-active signal: the visible-consent model's state source --------
// True from the first daemon command until closeBackend/detach — the panel
// auto-opens and its banner renders while this holds.

const agentActiveListeners = new Set<(sessionId: string, active: boolean) => void>();
const activeSessions = new Set<string>();

function setAgentActive(sessionId: string, next: boolean): void {
  const was = activeSessions.has(sessionId);
  if (was === next) return;
  if (next) activeSessions.add(sessionId);
  else activeSessions.delete(sessionId);
  for (const listener of agentActiveListeners) {
    try {
      listener(sessionId, next);
    } catch {
      /* a failing consumer must not swallow the state transition */
    }
  }
}

/** Subscribe to the agent-active signal. Returns the unsubscribe. */
export function onBrowserHostAgentActive(listener: (sessionId: string, active: boolean) => void): () => void {
  agentActiveListeners.add(listener);
  return () => agentActiveListeners.delete(listener);
}

/** Current agent-active state — for components mounting mid-control. */
export function browserHostAgentActive(sessionId: string): boolean {
  return activeSessions.has(sessionId);
}

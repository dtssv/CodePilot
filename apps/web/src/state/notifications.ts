// Desktop/browser notifications when a long-running turn finishes or an
// approval needs attention while the user is looking elsewhere. Uses the
// desktop preload bridge when available (native Electron Notification) and
// falls back to the standard Web Notifications API. Fully no-ops where
// notifications are unavailable or permission is denied.

const MIN_RUN_MS = 10_000; // Only notify for turns that ran long enough to matter.

let permissionAsked = false;

export interface DesktopNotificationAction {
  id: string;
  text: string;
}

export interface DesktopNotificationEvent {
  kind: "click" | "action";
  id: string;
  actionId?: string;
}

type DesktopNotificationBridge = {
  showNotification?(payload: { id: string; title: string; body: string; actions?: DesktopNotificationAction[] }): unknown;
  onNotificationEvent?(handler: (event: DesktopNotificationEvent) => void): () => void;
};

type NotificationHandlers = {
  onClick?: (() => void) | undefined;
  onAction?: ((actionId: string) => void) | undefined;
};

const notificationHandlers = new Map<string, NotificationHandlers>();
let subscribedBridge: DesktopNotificationBridge | undefined;

function desktopBridge(): DesktopNotificationBridge | undefined {
  try {
    if (typeof window === "undefined") return undefined;
    return (window as unknown as { codepilotDesktop?: DesktopNotificationBridge }).codepilotDesktop;
  } catch {
    return undefined;
  }
}

function subscribeDesktopEvents(desktop: DesktopNotificationBridge): void {
  if (!desktop.onNotificationEvent || subscribedBridge === desktop) return;
  subscribedBridge = desktop;
  desktop.onNotificationEvent((event) => {
    const handlers = notificationHandlers.get(event.id);
    if (!handlers) return;
    if (event.kind === "action") {
      notificationHandlers.delete(event.id);
      handlers.onAction?.(event.actionId ?? "");
      return;
    }
    // Windows toast activation can surface the body click (window focus) and
    // the protocol action on separate paths. Keep an action-capable handler
    // alive across the click so a slightly later Allow/Deny still settles.
    if (!handlers.onAction) notificationHandlers.delete(event.id);
    handlers.onClick?.();
  });
}

/** Protocol-safe notification tag fragment: Windows toast protocol URIs carry
 * the id in a query string; `#` and other reserved characters there are
 * fragile across activation paths, so sanitize them away. */
function notificationTagPart(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 160);
}

function canNotify(): boolean {
  return typeof Notification !== "undefined";
}

/** True when the app window is minimized/hidden or another application has
 * focus. Tests stub `document`; absence means a non-DOM host is focused. */
export function isWindowUnfocused(): boolean {
  if (typeof document === "undefined") return false;
  if (document.visibilityState !== "visible") return true;
  return typeof document.hasFocus === "function" && !document.hasFocus();
}

/** Ask for permission once, lazily, the first time a run starts. */
export function primeNotifications(): void {
  // Native Electron notifications need no renderer permission prompt.
  if (desktopBridge()?.showNotification) return;
  if (!canNotify() || permissionAsked) return;
  permissionAsked = true;
  if (Notification.permission === "default") {
    void Notification.requestPermission().catch(() => {});
  }
}

function present(opts: {
  title: string;
  body: string;
  tag: string;
  requireInteraction?: boolean;
  actions?: DesktopNotificationAction[];
  onClick?: (() => void) | undefined;
  onAction?: ((actionId: string) => void) | undefined;
}): void {
  const desktop = desktopBridge();
  if (desktop?.showNotification) {
    try {
      if (opts.onClick || opts.onAction) {
        notificationHandlers.set(opts.tag, { onClick: opts.onClick, onAction: opts.onAction });
      }
      subscribeDesktopEvents(desktop);
      void Promise.resolve(
        desktop.showNotification({
          id: opts.tag,
          title: opts.title,
          body: opts.body,
          ...(opts.actions && opts.actions.length > 0 ? { actions: opts.actions } : {}),
        }),
      ).catch(() => {});
      return;
    } catch {
      notificationHandlers.delete(opts.tag);
      /* fall through to Web Notifications */
    }
  }
  if (!canNotify() || Notification.permission !== "granted") return;
  try {
    const n = new Notification(opts.title, {
      body: opts.body,
      tag: opts.tag,
      ...(opts.requireInteraction ? { requireInteraction: true } : {}),
    });
    if (opts.onClick) {
      n.onclick = () => {
        window.focus();
        opts.onClick?.();
        n.close();
      };
    }
  } catch {
    /* ignore */
  }
}

/**
 * Notify that a turn finished. Suppressed when the document is focused (the
 * user is already watching) or the run was too short to warrant interrupting.
 */
export function notifyTurnComplete(opts: { title: string; body: string; startedAt: number | undefined; onClick?: () => void }): void {
  if (!isWindowUnfocused()) return;
  if (opts.startedAt !== undefined && Date.now() - opts.startedAt < MIN_RUN_MS) return;
  present({
    title: opts.title,
    body: opts.body,
    tag: "codepilot-turn",
    onClick: opts.onClick,
  });
}

/**
 * Notify that an approval is waiting while another application is in front.
 * Unlike turn completion this is always actionable, so there is no minimum-run
 * gate and the toast requests interaction until dismissed.
 */
export function notifyPermissionPending(opts: {
  requestId: string;
  title: string;
  body: string;
  actions?: DesktopNotificationAction[];
  onClick?: () => void;
  onAction?: (actionId: string) => void;
}): void {
  if (!isWindowUnfocused()) return;
  present({
    title: opts.title,
    body: opts.body,
    tag: `codepilot-permission-${notificationTagPart(opts.requestId)}`,
    requireInteraction: true,
    actions: opts.actions,
    onClick: opts.onClick,
    onAction: opts.onAction,
  });
}

/** Notify that a question prompt needs the user's answer while away. */
export function notifyQuestionPending(opts: { requestId: string; title: string; body: string; onClick?: () => void }): void {
  if (!isWindowUnfocused()) return;
  present({
    title: opts.title,
    body: opts.body,
    tag: `codepilot-question-${notificationTagPart(opts.requestId)}`,
    requireInteraction: true,
    onClick: opts.onClick,
  });
}

/** Notify that a background session is blocked waiting for attention. */
export function notifySessionWaiting(opts: { sessionId: string; kind: "permission" | "question"; title: string; body: string; onClick?: () => void }): void {
  if (!isWindowUnfocused()) return;
  present({
    title: opts.title,
    body: opts.body,
    tag: `codepilot-waiting-${opts.kind}-${notificationTagPart(opts.sessionId)}`,
    requireInteraction: true,
    onClick: opts.onClick,
  });
}

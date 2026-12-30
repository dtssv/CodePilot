// Notification protocol + Windows toast XML primitives. Kept free of Electron
// so the URI round-trip and XML escaping can be unit-tested without a window.

export const NOTIFICATION_PROTOCOL = "codepilot-notify";

export interface DesktopNotificationAction {
  id: string;
  text: string;
}

export interface DesktopNotificationEvent {
  kind: "click" | "action";
  id: string;
  actionId?: string;
}

export function notificationEventUri(event: DesktopNotificationEvent): string {
  const params = new URLSearchParams();
  params.set("kind", event.kind);
  params.set("id", event.id);
  if (event.actionId) params.set("action", event.actionId);
  return `${NOTIFICATION_PROTOCOL}://event?${params.toString()}`;
}

export function parseNotificationUri(raw: string): DesktopNotificationEvent | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== `${NOTIFICATION_PROTOCOL}:`) return undefined;
  const kind = url.searchParams.get("kind");
  const id = url.searchParams.get("id")?.trim();
  if (!id || id.length > 200) return undefined;
  if (kind === "click") return { kind, id };
  if (kind === "action") {
    const actionId = url.searchParams.get("action")?.trim();
    if (!actionId || actionId.length > 64) return undefined;
    return { kind, id, actionId };
  }
  return undefined;
}

export function findNotificationUri(argv: readonly string[]): string | undefined {
  return argv.find((arg) => typeof arg === "string" && arg.startsWith(`${NOTIFICATION_PROTOCOL}://`));
}

export function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&apos;";
    }
  });
}

/** Windows toast XML with protocol-activated body + action buttons. Protocol
 * activation is what lets unpackaged Electron apps route button clicks back
 * into the running window (the WinRT foreground path drops structured
 * action arguments on several Electron versions). */
export function buildWindowsToastXml(input: {
  id: string;
  title: string;
  body: string;
  actions?: readonly DesktopNotificationAction[] | undefined;
}): string {
  const actions = (input.actions ?? []).slice(0, 3);
  const actionXml =
    actions.length > 0
      ? `<actions>${actions
          .map((action) => {
            const uri = notificationEventUri({
              kind: "action",
              id: input.id,
              actionId: action.id,
            });
            return `<action content="${escapeXml(action.text)}" arguments="${escapeXml(uri)}" activationType="protocol"/>`;
          })
          .join("")}</actions>`
      : "";
  return (
    `<toast launch="${escapeXml(notificationEventUri({ kind: "click", id: input.id }))}" activationType="protocol">` +
    `<visual><binding template="ToastGeneric"><text>${escapeXml(input.title)}</text><text>${escapeXml(input.body)}</text></binding></visual>` +
    `${actionXml}</toast>`
  );
}

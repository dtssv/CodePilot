// Process-level registry of desktop browser-host attachments. The protocol
// layer validates and registers attachments when a desktop client offers one;
// the session's browser backend factory consults the same registry when it
// lazily acquires a backend. Owning the registry here — not in protocol —
// keeps the dependency arrow one-directional: protocol depends on core, core
// already depends on the browser leaf, and neither contracts nor browser ever
// learn about transport.

import type { DesktopBackendChannel, DesktopHostEvent } from "@codepilot/browser/backend-desktop.js";

interface Attachment {
  attachmentId: string;
  channel: DesktopBackendChannel;
  listeners: Set<(event: DesktopHostEvent) => void>;
}

const attachments = new Map<string, Attachment>();

function makeAttachment(
  attachmentId: string,
  sendFn: (command: Record<string, unknown>) => Promise<unknown>,
): Attachment {
  const listeners = new Set<(event: DesktopHostEvent) => void>();
  const attachment: Attachment = {
    attachmentId,
    listeners,
    channel: {
      send: (command) => sendFn(command),
      onEvent: (handler) => {
        listeners.add(handler);
      },
    },
  };
  return attachment;
}

function fireDetached(attachment: Attachment): void {
  for (const listener of attachment.listeners) {
    try {
      listener({ kind: "detached" });
    } catch {
      /* a backend mid-teardown must not break the others */
    }
  }
}

/** Register a desktop host attachment for a session. Re-registration replaces
 * the previous attachment and detaches its channel, so a stale backend never
 * keeps driving a dead connection's browser. */
export function registerBrowserHost(
  sessionId: string,
  attachmentId: string,
  send: (command: Record<string, unknown>) => Promise<unknown>,
): void {
  const previous = attachments.get(sessionId);
  if (previous) fireDetached(previous);
  attachments.set(sessionId, makeAttachment(attachmentId, send));
}

/** Drop the attachment when its owning connection dies. Idempotent and
 * ownership-checked: a stale close event can never kill a newer attachment. */
export function unregisterBrowserHost(sessionId: string, attachmentId: string): void {
  const current = attachments.get(sessionId);
  if (!current || current.attachmentId !== attachmentId) return;
  attachments.delete(sessionId);
  fireDetached(current);
}

/** Route a host-pushed event into the attachment's listeners. Returns false
 * for unknown or stale attachments — the caller can then refuse the event. */
export function dispatchBrowserHostEvent(sessionId: string, attachmentId: string, event: DesktopHostEvent): boolean {
  const current = attachments.get(sessionId);
  if (!current || current.attachmentId !== attachmentId) return false;
  for (const listener of current.listeners) {
    try {
      listener(event);
    } catch {
      /* listener isolation — one backend's teardown never starves events */
    }
  }
  return true;
}

/** The live channel for a session, if a desktop host is attached. Consulted
 * lazily by the backend factory at first browser operation. */
export function browserHostChannel(sessionId: string): DesktopBackendChannel | undefined {
  return attachments.get(sessionId)?.channel;
}

/** Test-only: drop every attachment without firing (tests start clean). */
export function resetBrowserHostRegistry(): void {
  attachments.clear();
}

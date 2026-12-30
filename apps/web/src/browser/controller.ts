// Browser host controller: owns the attachment lifecycle for each session the
// desktop client has offered its visible browser to. Framework-free so the
// multi-session state machine is testable without a DOM — React integration is
// a thin effect in the layout. Attaching is a capability offer (zero user
// disturbance); control visibility comes from the agent-active signal
// consumers render, never from the attach itself.
//
// Attachments are deliberately kept per session: switching the visible
// conversation must not detach another session's browser host, or its tab
// could never keep working in the background while its panel is parked.

import { attachBrowserHost, type BrowserHostAttachment, type HostClientTransport } from "./hostClient.js";
import type { WebviewLike } from "./host.js";

export interface BrowserHostControllerDeps {
  transport: HostClientTransport;
  /** Persistent DOM container for one session's webviews. A webview outside
   * the DOM cannot navigate or render, so the container outlives any session
   * switch; inactive session panels park offscreen instead of unmounting. */
  containerForSession(sessionId: string): { appendChild(child: unknown): unknown };
  /** Production: () => document.createElement("webview"). Injected so tests
   * never touch a DOM. */
  createWebviewElement: () => WebviewLike;
}

export class BrowserHostController {
  private readonly attachments = new Map<string, BrowserHostAttachment>();
  private readonly pending = new Map<string, Promise<void>>();
  private disposed = false;

  constructor(private readonly deps: BrowserHostControllerDeps) {}

  /** The transport this controller was built with — reconnect detection
   * compares identities, a swapped peer means a worthless controller. */
  get transport(): HostClientTransport {
    return this.deps.transport;
  }

  /** Offer this client's browser surface for one session. Idempotent for an
   * already-attached or in-flight session; unlike a single-slot controller
   * this never detaches another session, so background browser work keeps
   * its host attachment across conversation switches. */
  async attachSession(sessionId: string): Promise<void> {
    if (this.disposed || this.attachments.has(sessionId)) return;
    const inflight = this.pending.get(sessionId);
    if (inflight) return inflight;
    const task = (async () => {
      try {
        const attachment = await attachBrowserHost(this.deps.transport, sessionId, () => {
          const view = this.deps.createWebviewElement();
          this.deps.containerForSession(sessionId).appendChild(view);
          return view;
        });
        if (this.disposed) {
          attachment.detach();
          return;
        }
        this.attachments.set(sessionId, attachment);
      } catch {
        /* leave no half-registered state so a later retry starts clean */
      } finally {
        this.pending.delete(sessionId);
      }
    })();
    this.pending.set(sessionId, task);
    return task;
  }

  /** Sessions that currently have a live host attachment. */
  attachedSessions(): string[] {
    return [...this.attachments.keys()];
  }

  isAttached(sessionId: string): boolean {
    return this.attachments.has(sessionId);
  }

  /** User-initiated stop for one session (or every session when omitted):
   * detach so further daemon commands fail loudly as unknown-attachment
   * errors — the agent sees a dead browser backend, never a silent no-op.
   * Re-opening the panel re-offers a fresh attachment for that session. */
  stop(sessionId?: string): void {
    if (sessionId !== undefined) {
      const attachment = this.attachments.get(sessionId);
      if (!attachment) return;
      this.attachments.delete(sessionId);
      attachment.detach();
      return;
    }
    for (const [id, attachment] of this.attachments) {
      this.attachments.delete(id);
      attachment.detach();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.pending.clear();
  }
}

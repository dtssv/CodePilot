// Browser host controller: owns the attachment lifecycle for the active
// session. Framework-free so the whole state machine is testable without a
// DOM — React integration is a thin effect in the layout. Attaching is a
// capability offer (zero user disturbance); control visibility comes from the
// agent-active signal consumers render, never from the attach itself.

import {
  attachBrowserHost,
  type BrowserHostAttachment,
  type HostClientTransport,
} from "./hostClient.js";
import type { WebviewLike } from "./host.js";

export interface BrowserHostControllerDeps {
  transport: HostClientTransport;
  /** Always-in-DOM element the agent's webviews live in. A webview outside
   * the DOM cannot navigate or render, so the container's lifetime must
   * cover every attachment. */
  container: { appendChild(child: unknown): unknown };
  /** Production: () => document.createElement("webview"). Injected so tests
   * never touch a DOM. */
  createWebviewElement: () => WebviewLike;
}

export class BrowserHostController {
  private current: BrowserHostAttachment | null = null;
  private sessionId: string | null = null;

  constructor(private readonly deps: BrowserHostControllerDeps) {}

  /** The transport this controller was built with — reconnect detection
   * compares identities, a swapped peer means a worthless controller. */
  get transport(): HostClientTransport {
    return this.deps.transport;
  }

  /** Offer this client's browser surface for the session. Idempotent for the
   * same session; a switch detaches the old attachment first. Failures leave
   * no half-registered state so a later retry starts clean. */
  async attachSession(sessionId: string): Promise<void> {
    if (this.sessionId === sessionId && this.current) return;
    this.detachCurrent();
    try {
      const attachment = await attachBrowserHost(this.deps.transport, sessionId, () => {
        const view = this.deps.createWebviewElement();
        this.deps.container.appendChild(view);
        return view;
      });
      this.current = attachment;
      this.sessionId = sessionId;
    } catch {
      this.current = null;
      this.sessionId = null;
    }
  }

  /** The session this controller currently offers a browser for. */
  attachedSession(): string | null {
    return this.current ? this.sessionId : null;
  }

  /** User-initiated stop: detach so further daemon commands fail loudly as
   * unknown-attachment errors — the agent sees a dead browser backend, never
   * a silent no-op. Re-attach happens on the next session switch or explicit
   * attach call. */
  stop(): void {
    this.detachCurrent();
    this.sessionId = null;
  }

  dispose(): void {
    this.detachCurrent();
    this.sessionId = null;
  }

  private detachCurrent(): void {
    this.current?.detach();
    this.current = null;
  }
}

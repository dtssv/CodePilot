// Host-side plugin-UI mediation: the single path every frame and every
// interaction event crosses, regardless of transport (in-process facade or
// isolated worker RPC). Responsibilities, in order:
//
//   1. capability enforcement — a plugin without the declared `ui`
//      permission is refused here, with an audit row, so neither transport
//      can bypass the gate;
//   2. schema validation — frames pass the declarative contract validator
//      before the host or any client ever sees them;
//   3. ownership bookkeeping — panels key by (plugin, panelId); a plugin can
//      neither occupy nor evict another plugin's panel, and interaction
//      events route only to the owning plugin's sink;
//   4. fan-out — accepted lifecycle facts emit through the session's
//      transient event channel; the latest frame per panel is mirrored so
//      late-joining clients can catch up without the worker replaying
//      anything.
//
// What the host deliberately does NOT do: hold interaction state, interpret
// or merge trees, or remember event sequences. State ownership stays in the
// worker; the mirror is a framebuffer, not a model.

import { validatePluginUiFrame, validatePluginUiEvent, type PluginUiFrame } from "./uiContract.js";

/** Panels per plugin cap. Bounds host memory and client render cost against
 * a worker looping render calls; legitimate dashboards need a handful. */
export const PLUGIN_UI_MAX_PANELS_PER_PLUGIN = 8;

export interface PluginUiLifecycleEvent {
  type: "plugin_ui";
  plugin: string;
  panelId: string;
  op: "render" | "update" | "unrender";
  frame?: Record<string, unknown> | undefined;
}

export interface PluginUiHostOptions {
  /** Capability gate: whether the plugin declared `ui` in its manifest
   * (with the session's strict-permissions posture applied). */
  allowsUi: (plugin: string) => boolean;
  /** Transient session-event emission for accepted lifecycle facts. */
  emit: (event: PluginUiLifecycleEvent) => void;
  /** Audit row sink for refusals. Rows mirror the extension_audit shape;
   * the session persists them through its normal audit channel. */
  audit: (row: { kind: "capability_denied" | "schema_validation"; subject: string; outcome: "denied" | "rejected"; detail: string }) => void;
}

type Sink = (panelId: string, event: unknown) => void;

interface PanelRecord {
  frame: PluginUiFrame;
}

export class PluginUiHost {
  private readonly allowsUi: (plugin: string) => boolean;
  private readonly emit: (event: PluginUiLifecycleEvent) => void;
  private readonly audit: PluginUiHostOptions["audit"];
  private readonly panels = new Map<string, Map<string, PanelRecord>>();
  private readonly sinks = new Map<string, Sink>();

  constructor(opts: PluginUiHostOptions) {
    this.allowsUi = opts.allowsUi;
    this.emit = opts.emit;
    this.audit = opts.audit;
  }

  private deny(plugin: string, detail: string): string {
    this.audit({
      kind: "capability_denied",
      subject: plugin,
      outcome: "denied",
      detail,
    });
    return detail;
  }

  private reject(plugin: string, detail: string): string {
    this.audit({
      kind: "schema_validation",
      subject: plugin,
      outcome: "rejected",
      detail,
    });
    return detail;
  }

  private gate(plugin: string): string | null {
    if (!this.allowsUi(plugin)) {
      return this.deny(plugin, `plugin "${plugin}" pushed a UI frame without declaring the "ui" permission in its manifest — refused`.slice(0, 300));
    }
    return null;
  }

  /** Create or replace a panel wholesale. Returns null on acceptance or the
   * refusal reason. */
  render(plugin: string, input: unknown, sink: Sink): string | null {
    const denied = this.gate(plugin);
    if (denied) return denied;
    const result = validatePluginUiFrame(input);
    if (!result.ok) return this.reject(plugin, result.reason.slice(0, 300));
    const { frame } = result;
    let owned = this.panels.get(plugin);
    if (!owned) {
      owned = new Map();
      this.panels.set(plugin, owned);
    }
    if (!owned.has(frame.panelId) && owned.size >= PLUGIN_UI_MAX_PANELS_PER_PLUGIN) {
      return this.deny(
        plugin,
        `plugin "${plugin}" already holds ${PLUGIN_UI_MAX_PANELS_PER_PLUGIN} panels — the per-plugin cap; unrender before opening more`.slice(0, 300),
      );
    }
    owned.set(frame.panelId, { frame });
    this.sinks.set(plugin, sink);
    this.emit({
      type: "plugin_ui",
      plugin,
      panelId: frame.panelId,
      op: "render",
      frame: frame as unknown as Record<string, unknown>,
    });
    return null;
  }

  /** Replace the tree of an existing panel. The title is sticky from the
   * creating render — a plugin retitles by re-rendering, keeping `update`
   * single-purpose. */
  update(plugin: string, panelId: string, root: unknown): string | null {
    const denied = this.gate(plugin);
    if (denied) return denied;
    const existing = this.panels.get(plugin)?.get(panelId);
    if (!existing) {
      return this.reject(plugin, `plugin "${plugin}" updated panel "${panelId}" which it has not rendered — render creates, update replaces`.slice(0, 300));
    }
    const candidate = {
      v: existing.frame.v,
      panelId,
      title: existing.frame.title,
      root,
    };
    const result = validatePluginUiFrame(candidate);
    if (!result.ok) return this.reject(plugin, result.reason.slice(0, 300));
    this.panels.get(plugin)!.set(panelId, { frame: result.frame });
    this.emit({
      type: "plugin_ui",
      plugin,
      panelId,
      op: "update",
      frame: result.frame as unknown as Record<string, unknown>,
    });
    return null;
  }

  /** Remove a panel. Idempotent: teardown paths race by nature, and an
   * absent panel is the desired end state either way. */
  unrender(plugin: string, panelId: string): void {
    const owned = this.panels.get(plugin);
    if (!owned?.delete(panelId)) return;
    if (owned.size === 0) this.panels.delete(plugin);
    this.emit({ type: "plugin_ui", plugin, panelId, op: "unrender" });
  }

  /** Drop every panel and the event sink a plugin owns — worker death or
   * runtime teardown. Panels without their state owner are zombies: keeping
   * them painted would present interaction affordances that route nowhere. */
  detach(plugin: string): void {
    this.sinks.delete(plugin);
    const owned = this.panels.get(plugin);
    if (!owned) return;
    this.panels.delete(plugin);
    for (const panelId of owned.keys()) {
      this.emit({ type: "plugin_ui", plugin, panelId, op: "unrender" });
    }
  }

  /** Mediate one inbound interaction event. Malformed events earn a refusal
   * reason; events for vanished panels or handler-less panels drop silently
   * — a click racing an unrender is normal operation, not an error. */
  deliverEvent(plugin: string, panelId: string, input: unknown): string | null {
    const result = validatePluginUiEvent(input);
    if (!result.ok) return result.reason;
    if (!this.panels.get(plugin)?.has(panelId)) return null;
    this.sinks.get(plugin)?.(panelId, result.event);
    return null;
  }

  /** Current frame mirror for late-joining clients. Plain data, newest
   * frame per panel — the same facts the live channel already emitted. */
  frames(): Array<{ plugin: string; panelId: string; frame: PluginUiFrame }> {
    const out: Array<{
      plugin: string;
      panelId: string;
      frame: PluginUiFrame;
    }> = [];
    for (const [plugin, owned] of this.panels) {
      for (const [panelId, record] of owned) {
        out.push({ plugin, panelId, frame: record.frame });
      }
    }
    return out;
  }
}

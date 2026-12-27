// Plugin-UI declarative component-tree type vocabulary. Dependency-free type
// definitions every participant shares: plugins produce trees, the host
// mediation layer validates them (the zod schemas live in
// @codepilot/plugins/uiContract — validation logic needs a dependency this
// package cannot take), and clients render them. Keeping the types here means
// a client never imports plugin internals to spell the contract.
//
// Versioning: trees carry `v`. The schema only ever grows new primitives or
// optional fields; existing meanings never change, so a host rendering v1
// today renders every v1 tree correctly forever.

/** Current contract version stamped on every panel frame. */
export const PLUGIN_UI_SCHEMA_VERSION = 1;

/* Frame-size caps. The tree crosses process boundaries and renders in the
 * host UI thread: unbounded input from a worker is a resource-exhaustion
 * surface even when structurally valid. Caps are generous for the dominated
 * scenarios (status display, result reports, interaction confirmation) and
 * reject everything else with an honest error. */
export const PLUGIN_UI_MAX_TREE_BYTES = 64 * 1024;
export const PLUGIN_UI_MAX_NODES = 300;
export const PLUGIN_UI_MAX_DEPTH = 24;
export const PLUGIN_UI_MAX_TEXT = 8000;
export const PLUGIN_UI_MAX_KEY = 64;
export const PLUGIN_UI_MAX_ROWS = 500;
export const PLUGIN_UI_MAX_OPTIONS = 200;

/** Semantic tone palette. Fixed enum by design: arbitrary colors would be an
 * unreviewed styling surface and could not adapt to host themes. */
export type PluginUiTone = "default" | "dim" | "accent" | "success" | "warning" | "error";

export const PLUGIN_UI_TONES: readonly PluginUiTone[] = ["default", "dim", "accent", "success", "warning", "error"];

/** Recursive node type — the declarative primitives. The tree carries no
 * functions, no HTML, and no arbitrary style; interactivity round-trips as
 * declarative events keyed by element, so a hostile or compromised plugin
 * never gains a code-execution or markup-injection surface in the host. */
export type PluginUiNode =
  | {
      type: "text";
      text: string;
      tone?: PluginUiTone | undefined;
      bold?: boolean | undefined;
    }
  | { type: "markdown"; text: string }
  | { type: "code"; text: string; language?: string | undefined }
  | {
      type: "box";
      direction?: "row" | "column" | undefined;
      gap?: "none" | "sm" | "md" | "lg" | undefined;
      children: PluginUiNode[];
    }
  | {
      type: "card";
      title?: string | undefined;
      tone?: PluginUiTone | undefined;
      children: PluginUiNode[];
    }
  | {
      type: "table";
      columns: Array<{ key: string; label: string }>;
      rows: Array<Array<string | number | boolean | null>>;
    }
  | {
      type: "keyValue";
      entries: Array<{
        label: string;
        value: string;
        tone?: PluginUiTone | undefined;
      }>;
    }
  | { type: "progress"; label?: string | undefined; value?: number | undefined }
  | {
      type: "button";
      key: string;
      label: string;
      tone?: "default" | "primary" | "danger" | undefined;
      disabled?: boolean | undefined;
    }
  | {
      type: "form";
      key: string;
      submitLabel?: string | undefined;
      children: PluginUiNode[];
    }
  | {
      type: "input";
      key: string;
      label?: string | undefined;
      value?: string | undefined;
      placeholder?: string | undefined;
      multiline?: boolean | undefined;
    }
  | {
      type: "select";
      key: string;
      label?: string | undefined;
      options: Array<{ value: string; label: string }>;
      value?: string | undefined;
    };

/** One panel frame: the complete render state of one anchored region. The
 * worker pushes whole frames; the host never merges, diffs, or interprets. */
export interface PluginUiFrame {
  v: typeof PLUGIN_UI_SCHEMA_VERSION;
  panelId: string;
  title?: string | undefined;
  root: PluginUiNode;
}

/** Declarative interaction events, host → worker. `press` carries the button
 * key only; `submit` carries the form key plus the committed values of every
 * input/select inside it. No event ever carries HTML, callbacks, or host
 * object references. */
export type PluginUiEvent = { type: "press"; key: string } | { type: "submit"; key: string; values: Record<string, string> };

/**
 * Permission confirmation dialog. Shows enough to approve without leaving the
 * terminal: bash → command + cwd; write → path + content preview; edit → path
 * + before→after diff; else → formatted target line. Keys: 1/y allow once,
 * 2/p always + project config, 3/g always + global user config, 4/n/Esc deny,
 * a always this session, 5/f deny with feedback, 6/s deny & stop the turn.
 *
 * Layout: primary buttons (allow / project always / global always / deny) on
 * one row, with session always, feedback, and stop on the hint line.
 * ←→/↑↓+↵ mouse-free.
 */

import type { PermissionProfile, PermissionResolution } from "@codepilot/core";
import { permissionTriggerLine } from "@codepilot/ui-kit";
import { Box, useInput } from "ink";
import React from "react";
import { isEscape } from "./keys.js";
import { Text } from "./safeText.js";
import { ShellCommand } from "./TranscriptView.js";
import { changeCounts, color, glyph, oneLine, patchTouches, toolCategory, toolTarget, toolVerb } from "./theme.js";

export interface PermissionPromptProps {
  toolName: string;
  input: unknown;
  reason: string;
  /** Server-computed deciding cause (rule/floor/boundary + rule scope) —
   * rendered through the shared ui-kit explanation line so every client
   * phrases it identically. Absent on legacy construction paths. */
  provenance?: import("@codepilot/core").PolicyProvenance;
  /** Live-disk before/after preview (preferred over raw search/replace). */
  preview?: string;
  /** Domain-gated network call: relabels options 2/3 as "this domain". */
  networkDomain?: { host: string; hosts: string[]; kind: "fetch" | "search"; rule: string };
  /** Server-computed "always" grant shape. When absent AND the ask is not a
   * special flow (domain / mode-switch / sandbox folder / escalation), no
   * always-grant can ever settle this prompt — the buttons are hidden rather
   * than offered as a no-op. When present, the hint names exactly the rules
   * the grant records. */
  alwaysProposal?: { rules: string[]; exact?: boolean; triggers?: string[]; why?: string };
  /** Decision-time permission/sandbox posture shared with other clients. */
  profile?: PermissionProfile;
  /** Sandbox-folder expansion / jail-drop escalation flows: their "always"
   * has its own meaning (persist folder / session escalation rule) and stays
   * available regardless of alwaysProposal. */
  sandboxExpand?: { path: string };
  sandboxEscalation?: true;
  /** Additional approval requests already raised behind this one. */
  queued?: { toolName: string; input: unknown }[];
  onDecide: (resolution: PermissionResolution) => void;
  /** `e` — one-shot model explanation of what this call does and its risk.
   * Absent when the session cannot explain (no provider); the key is hidden
   * then rather than failing noisily. */
  onExplain?: () => Promise<string>;
}

type OptionAction = "allow" | "always" | "always-project" | "always-user" | "deny" | "deny-feedback" | "abort";

function isModeSwitch(toolName: string, input: unknown): boolean {
  if (toolName === "suggest_mode") return true;
  if (toolName !== "plan") return false;
  return (input as { action?: unknown } | null)?.action === "done";
}

/** Display form of a stored rule: `bash(npm test *)` → `npm test *`. */
function ruleDisplay(rule: string): string {
  const m = /^bash\((.*)\)$/.exec(rule);
  return m ? m[1]! : rule;
}

function grantSummary(proposal: NonNullable<PermissionPromptProps["alwaysProposal"]>): string {
  const shown = proposal.rules.map(ruleDisplay);
  const list = shown.length <= 2 ? shown.join(" + ") : `${shown.slice(0, 2).join(" + ")} +${shown.length - 2} more`;
  return proposal.exact ? `this exact command line` : list;
}

function optionsFor(
  toolName: string,
  input: unknown,
  net?: PermissionPromptProps["networkDomain"],
  alwaysAvailable?: boolean,
  proposal?: PermissionPromptProps["alwaysProposal"],
  escalation?: boolean,
): { label: string; keyHint: string; action: OptionAction; hint: string }[] {
  const mode = isModeSwitch(toolName, input);
  if (net && !mode) {
    const multi = net.hosts.length > 1;
    const hostLabel = multi ? `${net.hosts.length} listed fallback hosts` : net.host;
    return [
      { label: "Allow once", keyHint: "1/y", action: "allow", hint: "Approve this request only." },
      {
        label: multi ? "Domains (project)" : "Domain (project)",
        keyHint: "2/p",
        action: "always-project",
        hint: multi
          ? `Save one rule per listed host to this project's config; a future unlisted host still asks.`
          : `Also save ${net.rule} to this project's config for future sessions.`,
      },
      {
        label: multi ? "Domains (global)" : "Domain (global)",
        keyHint: "3/g",
        action: "always-user",
        hint: multi
          ? `Save one rule per listed host to the global user config; a future unlisted host still asks.`
          : `Also save ${net.rule} to the global user config for every project.`,
      },
      {
        label: multi ? "Allow listed domains" : "Allow domain",
        keyHint: "a",
        action: "always",
        hint: multi
          ? `Allow ${toolName} to reach all ${hostLabel} for the rest of this session; a future unlisted host still asks.`
          : `Allow ${toolName} to reach ${net.host} for the rest of this session.`,
      },
      { label: "Deny", keyHint: "4/n", action: "deny", hint: "Reject this request." },
      { label: "Deny w/ feedback", keyHint: "5/f", action: "deny-feedback", hint: "Reject and tell the model what to do instead." },
      { label: "Deny & stop", keyHint: "6/s", action: "abort", hint: "Reject this call and end the whole turn." },
    ];
  }
  const alwaysHint = mode
    ? "Auto-accept future mode suggestions for this session."
    : proposal
      ? `Don't ask again for ${grantSummary(proposal)} — this session.${proposal.exact && proposal.why ? ` (${proposal.why})` : ""}`
      : "Approve matching calls for this session.";
  const projectHint = mode
    ? "Also save auto-accept mode suggestions to this project's config."
    : proposal
      ? `Also save ${grantSummary(proposal)} to this project's config for future sessions.`
      : "Also save the rule to this project's config for future sessions.";
  const globalHint = mode
    ? "Also save auto-accept mode suggestions to the global user config."
    : proposal
      ? `Also save ${grantSummary(proposal)} to the global user config for every project.`
      : "Also save the rule to the global user config for every project.";
  const opts: { label: string; keyHint: string; action: OptionAction; hint: string }[] = [
    {
      label: mode ? "Switch once" : "Allow once",
      keyHint: "1/y",
      action: "allow",
      hint: mode ? "Approve this mode switch only." : "Approve this invocation only.",
    },
  ];
  // The always buttons exist only when the grant can actually settle future
  // asks — hard floors and invisible-payload commands omit them entirely.
  // Escalation stays session-scoped: it is never persisted.
  if (alwaysAvailable !== false) {
    if (escalation) {
      opts.push({
        label: "Always allow",
        keyHint: "2/a",
        action: "always",
        hint: alwaysHint,
      });
    } else {
      opts.push(
        {
          label: mode ? "Always switch (project)" : "Always (project)",
          keyHint: "2/p",
          action: "always-project",
          hint: projectHint,
        },
        {
          label: mode ? "Always switch (global)" : "Always (global)",
          keyHint: "3/g",
          action: "always-user",
          hint: globalHint,
        },
        {
          label: mode ? "Always switch" : "Always this session",
          keyHint: "a",
          action: "always",
          hint: alwaysHint,
        },
      );
    }
  }
  opts.push(
    { label: "Deny", keyHint: "4/n", action: "deny", hint: "Reject this invocation." },
    { label: "Deny w/ feedback", keyHint: "5/f", action: "deny-feedback", hint: "Reject and tell the model what to do instead." },
    { label: "Deny & stop", keyHint: "6/s", action: "abort", hint: "Reject this call and end the whole turn." },
  );
  return opts;
}

/**
 * Primary decisions are allow / project always / global always / deny.
 * Session always stays one keystroke away. Escalation keeps session always
 * on the primary row because it is never persisted.
 */
function primaryIndices(opts: { action: OptionAction }[]): number[] {
  const hasPersistedAlways = opts.some((o) => o.action === "always-project" || o.action === "always-user");
  const want: OptionAction[] = hasPersistedAlways
    ? ["allow", "always-project", "always-user", "deny"]
    : ["allow", "always", "deny"];
  return opts.map((o, i) => (want.includes(o.action) ? i : -1)).filter((i) => i >= 0);
}
function secondaryIndices(opts: { action: OptionAction }[]): number[] {
  const hasPersistedAlways = opts.some((o) => o.action === "always-project" || o.action === "always-user");
  const want: OptionAction[] = hasPersistedAlways
    ? ["always", "deny-feedback", "abort"]
    : ["deny-feedback", "abort"];
  return opts.map((o, i) => (want.includes(o.action) ? i : -1)).filter((i) => i >= 0);
}

export function PermissionPrompt(props: PermissionPromptProps): React.ReactElement {
  const { toolName, input, reason, preview, networkDomain, onDecide } = props;
  const mode = isModeSwitch(toolName, input);
  // "always" exists when the server says a grant can settle this ask, or the
  // flow carries its own working always semantics (domain, mode switch,
  // sandbox folder, escalation).
  const alwaysAvailable =
    Boolean(networkDomain) ||
    mode ||
    Boolean(props.sandboxExpand) ||
    props.sandboxEscalation === true ||
    Boolean(props.alwaysProposal && props.alwaysProposal.rules.length > 0);
  const OPTIONS = React.useMemo(
    () => optionsFor(toolName, input, networkDomain, alwaysAvailable, props.alwaysProposal, props.sandboxEscalation === true),
    [toolName, input, networkDomain, alwaysAvailable, props.alwaysProposal, props.sandboxEscalation],
  );
  const PRIMARY = React.useMemo(() => primaryIndices(OPTIONS), [OPTIONS]);
  const SECONDARY = React.useMemo(() => secondaryIndices(OPTIONS), [OPTIONS]);
  const [idx, setIdx] = React.useState(0);
  // When true, the prompt switches to a one-line feedback editor; Enter submits
  // the typed correction as a decline-with-feedback, Esc cancels back to the
  // option list.
  const [feedbackMode, setFeedbackMode] = React.useState(false);
  const [feedback, setFeedback] = React.useState("");
  const [explanation, setExplanation] = React.useState<
    { status: "loading" } | { status: "ok"; text: string } | { status: "error"; text: string } | null
  >(null);

  const act = React.useCallback(
    (action: OptionAction) => {
      if (action === "deny-feedback") {
        setFeedbackMode(true);
        return;
      }
      if (action === "abort") {
        onDecide({ decision: "abort" });
        return;
      }
      onDecide(action);
    },
    [onDecide],
  );

  useInput(
    (ch, key) => {
      if (feedbackMode) {
        if (key.return) {
          const text = feedback.trim();
          onDecide(text.length > 0 ? { decision: "deny", feedback: text } : "deny");
        } else if (isEscape(ch, key)) {
          setFeedbackMode(false);
          setFeedback("");
        } else if (key.backspace || key.delete) {
          setFeedback((s) => s.slice(0, -1));
        } else if (ch && !key.ctrl && !key.meta) {
          setFeedback((s) => s + ch);
        }
        return;
      }
      if (key.upArrow || key.leftArrow) setIdx((i) => (i - 1 + PRIMARY.length) % PRIMARY.length);
      else if (key.downArrow || key.rightArrow) setIdx((i) => (i + 1) % PRIMARY.length);
      else if (key.return) act(OPTIONS[PRIMARY[idx % PRIMARY.length]!]!.action);
      else if (isEscape(ch, key)) onDecide("deny");
      else if (ch === "1" || ch === "y" || ch === "Y") onDecide("allow");
      else if ((ch === "a" || ch === "A") && OPTIONS.some((o) => o.action === "always")) onDecide("always");
      else if ((ch === "2" || ch === "p" || ch === "P") && OPTIONS.some((o) => o.action === "always-project")) onDecide("always-project");
      else if ((ch === "2" || ch === "a" || ch === "A") && OPTIONS.some((o) => o.action === "always") && !OPTIONS.some((o) => o.action === "always-project")) onDecide("always");
      else if ((ch === "3" || ch === "g" || ch === "G") && OPTIONS.some((o) => o.action === "always-user")) onDecide("always-user");
      else if (ch === "4" || ch === "n" || ch === "N") onDecide("deny");
      else if ((ch === "e" || ch === "E") && props.onExplain && explanation === null) {
        setExplanation({ status: "loading" });
        props
          .onExplain()
          .then((text) => setExplanation({ status: "ok", text }))
          .catch((err: unknown) =>
            setExplanation({ status: "error", text: err instanceof Error ? err.message : String(err) }),
          );
      } else if (ch === "5" || ch === "f" || ch === "F") act("deny-feedback");
      else if (ch === "6" || ch === "s" || ch === "S") onDecide({ decision: "abort" });
    },
    { isActive: true },
  );

  const verb = toolVerb(toolName, input);
  const target = toolTarget(input);
  const counts = changeCounts(toolName, input);

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={color.warn} paddingX={1}>
      <Text bold color={color.warn}>
        {glyph.warn} Approval needed
      </Text>
      <Box marginTop={1}>
        <Text color={color.faint}>{verb} </Text>
        <Text bold>{target || "…"}</Text>
        {counts?.added ? <Text color={color.add}> +{counts.added}</Text> : null}
        {counts?.removed ? <Text color={color.remove}> −{counts.removed}</Text> : null}
      </Box>
      {reason ? <Text color={color.faint}>{reason}</Text> : null}
      {(() => {
        if (!props.provenance) return null;
        const line = permissionTriggerLine(props.provenance);
        return line ? <Text color={color.faint}>{line}</Text> : null;
      })()}
      {props.profile ? (
        <Box flexDirection="column">
          {props.profile.summary.map((line) => (
            <Text key={line} color={color.faint}>{line}</Text>
          ))}
          {props.profile.warnings.map((line) => (
            <Text key={line} color={color.warn}>{line}</Text>
          ))}
        </Box>
      ) : null}
      {(() => {
        // "Which command triggered this" — only worth a line of its own when
        // the trigger is not literally the whole displayed command (compound
        // commands: one segment forced the ask, the rest were along for the ride).
        const triggers = props.alwaysProposal?.triggers;
        if (!triggers || triggers.length === 0) return null;
        const whole = typeof (input as { command?: unknown } | null)?.command === "string"
          ? ((input as { command: string }).command.trim())
          : "";
        if (triggers.length === 1 && triggers[0]!.trim() === whole) return null;
        return (
          <Text color={color.faint}>
            triggered by: {triggers.map((t) => oneLine(t, 80)).join("  ·  ")}
          </Text>
        );
      })()}

      {networkDomain && networkDomain.hosts.length > 1 ? (
        <Text color={color.faint}>
          {networkDomain.host} has {networkDomain.hosts.length - 1} backup host{networkDomain.hosts.length - 1 === 1 ? "" : "s"} — always covers all {networkDomain.hosts.length}; any other host still asks.
        </Text>
      ) : null}
      {props.alwaysProposal && props.alwaysProposal.rules.length > 0 ? (
        <Text color={color.faint}>
          won't ask again for: {props.alwaysProposal.rules.map((r) => oneLine(ruleDisplay(r), 60)).join("  ·  ")}
          {props.alwaysProposal.exact ? " (exact line only)" : ""}
        </Text>
      ) : null}

      {props.queued && props.queued.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={color.warn}>
            {props.queued.length + 1} approvals are pending; each starts only after its own approval.
          </Text>
          {props.queued.slice(0, 4).map((q, i) => (
            <Text key={`${q.toolName}-${i}`} color={color.faint}>
              {i + 2}. {q.toolName} {oneLine(toolTarget(q.input) || "", 72)}
            </Text>
          ))}
          {props.queued.length > 4 ? <Text color={color.faint}>… +{props.queued.length - 4} more</Text> : null}
        </Box>
      ) : null}

      {preview ? <LivePreview text={preview} /> : <DetailPreview toolName={toolName} input={input} />}

      {explanation !== null ? (
        <Box flexDirection="column" marginTop={1} borderStyle="single" borderColor={color.info} paddingX={1}>
          {explanation.status === "loading" ? (
            <Text color={color.faint}>explaining…</Text>
          ) : (
            <Text color={explanation.status === "error" ? color.remove : undefined}>
              {explanation.text}
            </Text>
          )}
        </Box>
      ) : null}

      {feedbackMode ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={color.warn}>Deny and tell the model what to do instead:</Text>
          <Box borderStyle="single" borderColor={color.edge} paddingX={1} marginTop={1}>
            <Text>
              {feedback.length > 0 ? feedback : <Text color={color.faint}>type a correction…</Text>}
              <Text color={color.accent}>▌</Text>
            </Text>
          </Box>
          <Box marginTop={1}>
            <Text color={color.faint}>↵ send feedback {glyph.dot} esc cancel</Text>
          </Box>
        </Box>
      ) : (
        <>
          <Box marginTop={1} flexDirection="row">
            {PRIMARY.map((optIdx, i) => {
              const opt = OPTIONS[optIdx]!;
              const selected = i === idx;
              return (
                <Box key={opt.action} marginRight={2}>
                  <Text
                    bold={selected}
                    color={selected ? color.accent : undefined}
                    backgroundColor={selected ? color.selection : undefined}
                  >
                    {selected ? ` ${opt.label} ` : `  ${opt.label}  `}
                  </Text>
                  <Text color={color.faint}> {opt.keyHint}</Text>
                </Box>
              );
            })}
          </Box>
          <Box marginTop={1}>
            <Text color={color.faint}>{OPTIONS[PRIMARY[idx % PRIMARY.length]!]!.hint}</Text>
          </Box>
          <Box>
            <Text color={color.faint}>
              {props.onExplain ? "e explain · " : ""}more: {SECONDARY.map((i) => {
                const opt = OPTIONS[i];
                return opt ? `${opt.keyHint.split("/")[0]} ${opt.label.toLowerCase()}` : null;
              }).filter(Boolean).join(" · ")} {glyph.dot} ←→ select {glyph.dot} ↵ confirm {glyph.dot} esc deny
            </Text>
          </Box>
        </>
      )}
    </Box>
  );
}

/** Precomputed live-disk diff from core (`req.preview`). */
function LivePreview({ text }: { text: string }): React.ReactElement {
  const lines = text.replace(/\n$/, "").split("\n");
  const max = 14;
  return (
    <Box flexDirection="column" marginTop={1} borderStyle="single" borderColor={color.edge} paddingX={1}>
      {lines.slice(0, max).map((line, i) => {
        const tone =
          line.startsWith("+") && !line.startsWith("+++")
            ? color.add
            : line.startsWith("-") && !line.startsWith("---")
              ? color.remove
              : color.faint;
        return (
          <Text key={i} color={tone}>
            {oneLine(line, 120)}
          </Text>
        );
      })}
      {lines.length > max ? <Text color={color.faint}>  … {lines.length - max} more lines</Text> : null}
    </Box>
  );
}

/** Tool-specific detail so the user can judge the call without scrolling the
 * transcript back. Kept compact: a few lines, truncated with elision. */
function DetailPreview({ toolName, input }: { toolName: string; input: unknown }): React.ReactElement | null {
  if (!input || typeof input !== "object") return null;
  const o = input as Record<string, unknown>;
  const category = toolCategory(toolName);

  if (category === "bash" && typeof o.command === "string") {
    return (
      <Box flexDirection="column" marginTop={1} borderStyle="single" borderColor={color.edge} paddingX={1}>
        <ShellCommand command={o.command} maxLines={12} />
        {typeof o.cwd === "string" ? <Text color={color.faint}>in {o.cwd}</Text> : null}
      </Box>
    );
  }

  if (category === "write" && typeof o.content === "string") {
    const lines = o.content.replace(/\n$/, "").split("\n");
    return (
      <Box flexDirection="column" marginTop={1} borderStyle="single" borderColor={color.edge} paddingX={1}>
        {lines.slice(0, 5).map((line, i) => (
          <Text key={i} color={color.add}>+ {oneLine(line, 100)}</Text>
        ))}
        {lines.length > 5 ? <Text color={color.faint}>  … {lines.length - 5} more lines</Text> : null}
      </Box>
    );
  }

  if (category === "edit" && typeof o.patch === "string") {
    const touches = patchTouches(o.patch);
    return (
      <Box flexDirection="column" marginTop={1} borderStyle="single" borderColor={color.edge} paddingX={1}>
        {touches.slice(0, 8).map((t, i) => (
          <Text key={i}>
            <Text color={t.op === "add" ? color.add : t.op === "delete" ? color.remove : color.faint}>
              {t.op === "add" ? "+" : t.op === "delete" ? "−" : "~"}
            </Text>
            {" "}
            {oneLine(t.path, 100)}
          </Text>
        ))}
        {touches.length > 8 ? <Text color={color.faint}>  … {touches.length - 8} more files</Text> : null}
      </Box>
    );
  }

  if (category === "edit") {
    const before = o.search ?? o.old_string ?? o.old_str;
    const after = o.replace ?? o.new_string ?? o.new_str;
    if (typeof before !== "string" && typeof after !== "string") return null;
    const beforeLines = typeof before === "string" ? before.replace(/\n$/, "").split("\n") : [];
    const afterLines = typeof after === "string" ? after.replace(/\n$/, "").split("\n") : [];
    return (
      <Box flexDirection="column" marginTop={1} borderStyle="single" borderColor={color.edge} paddingX={1}>
        {beforeLines.slice(0, 3).map((line, i) => (
          <Text key={`r${i}`} color={color.remove}>− {oneLine(line, 100)}</Text>
        ))}
        {beforeLines.length > 3 ? <Text color={color.faint}>  … {beforeLines.length - 3} more removed</Text> : null}
        {afterLines.slice(0, 5).map((line, i) => (
          <Text key={`a${i}`} color={color.add}>+ {oneLine(line, 100)}</Text>
        ))}
        {afterLines.length > 5 ? <Text color={color.faint}>  … {afterLines.length - 5} more added</Text> : null}
      </Box>
    );
  }

  return null;
}

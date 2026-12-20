import type { PermissionResolution } from "@codepilot/core";
import { permissionTriggerLine } from "@codepilot/ui-kit";
import { useEffect, useRef, useState } from "react";
import { t } from "../../i18n.js";
import { localizePermissionReason } from "../../permissionReason.js";
import type { PendingPermission } from "../../protocol/client.js";
import { CheckIcon, ShieldIcon } from "../Icons.js";
import { CategoryIcon } from "./icons.js";
import { formatInput } from "./Steps.js";

/**
 * Tool approval, rendered at the end of the transcript (not a modal) so the
 * user can still scroll and read what led to the request. The command is
 * shown verbatim and untruncated: approving something you cannot fully read
 * is exactly what this card exists to prevent.
 */
function isModeSwitchRequest(req: PendingPermission): boolean {
  if (req.toolName === "suggest_mode") return true;
  if (req.toolName !== "plan") return false;
  const action = (req.input as { action?: unknown } | null)?.action;
  return action === "done";
}

/** Display form of a stored rule: `bash(npm test *)` → `npm test *`. */
function ruleDisplay(rule: string): string {
  const m = /^bash\((.*)\)$/.exec(rule);
  return m ? m[1]! : rule;
}

function grantSummary(proposal: NonNullable<PendingPermission["alwaysProposal"]>): string {
  const shown = proposal.rules.map(ruleDisplay);
  const list = shown.length <= 2 ? shown.join(" + ") : `${shown.slice(0, 2).join(" + ")} ${t("+$1 more").replace("$1", String(shown.length - 2))}`;
  return proposal.exact ? t("this exact command line") : list;
}

export function PermissionCard({
  req,
  onDecide,
  autoFocus = true,
}: {
  req: PendingPermission;
  onDecide(resolution: PermissionResolution, requestId?: string): void;
  autoFocus?: boolean;
}): React.ReactElement {
  const allowRef = useRef<HTMLButtonElement>(null);
  // Decline-with-feedback: when the user clicks "Deny with feedback", reveal a
  // textarea whose contents ride back as the tool result the model sees.
  const [feedbackMode, setFeedbackMode] = useState(false);
  const [feedback, setFeedback] = useState("");
  const feedbackRef = useRef<HTMLTextAreaElement>(null);
  const modeSwitch = isModeSwitchRequest(req);
  // Domain-gated web_fetch / web_search: the three choices are "once",
  // "this domain for the session" and "save this domain to the project".
  const net = req.networkDomain;
  const netHostCount = net?.hosts.length ?? 0;
  const netLabel = net
    ? netHostCount > 1
      ? t("$COUNT listed hosts").replaceAll("$COUNT", String(netHostCount))
      : net.host
    : undefined;
  // The always buttons exist only when a grant can actually settle future
  // asks: server-computed proposal, or a flow whose always has its own working
  // semantics (domain, mode switch, sandbox folder, escalation). Hard floors
  // and invisible-payload commands render no always button at all.
  const alwaysAvailable =
    Boolean(net) ||
    modeSwitch ||
    Boolean(req.sandboxExpand) ||
    req.sandboxEscalation === true ||
    Boolean(req.alwaysProposal && req.alwaysProposal.rules.length > 0);
  const grantText = req.alwaysProposal ? grantSummary(req.alwaysProposal) : undefined;
  // "Which command triggered this" — only its own line when the trigger is not
  // literally the whole displayed command (compound commands).
  const triggers = req.alwaysProposal?.triggers;
  const wholeCommand =
    typeof (req.input as { command?: unknown } | null)?.command === "string"
      ? (req.input as { command: string }).command.trim()
      : "";
  const showTriggers =
    triggers && triggers.length > 0 && !(triggers.length === 1 && triggers[0]!.trim() === wholeCommand);
  useEffect(() => {
    if (autoFocus) allowRef.current?.focus();
  }, [req.requestId, autoFocus]);
  useEffect(() => {
    if (feedbackMode) feedbackRef.current?.focus();
  }, [feedbackMode]);
  return (
    <div className="animate-fade-in overflow-hidden rounded-xl border border-[var(--color-warn)]/40 bg-[var(--color-surface-raised)] shadow-lg shadow-black/10">
      <div className="flex items-center gap-2 border-b border-[var(--color-edge-subtle)] bg-[var(--color-warn-dim)] px-3 py-2 text-[12px] text-[var(--color-warn)]">
        <ShieldIcon className="h-3.5 w-3.5" />
        <span className="font-semibold">{t("Permission required")}</span>
        <span className="text-[var(--color-ink-dim)]">
          · {modeSwitch ? t("CodePilot wants to switch mode") : t("CodePilot wants to run")}
        </span>
        <span className="cp-chip">
          <CategoryIcon name={req.toolName} className="h-3 w-3" />
          {req.toolName}
        </span>
      </div>
      <div className="p-3">
        {req.reason && (
          <div className="mb-2 text-[12px] text-[var(--color-ink-dim)]">
            {localizePermissionReason(req.reason)}
          </div>
        )}
        {(() => {
          if (!req.provenance) return null;
          const line = permissionTriggerLine(req.provenance);
          return line ? (
            <div className="mb-2 text-[12px] text-[var(--color-ink-dim)]">{line}</div>
          ) : null;
        })()}
        {net && netHostCount > 1 ? (
          <div className="mb-2 text-[12px] text-[var(--color-ink-dim)]">
            {t("Network fallback group: $HOSTS. Always covers every listed host; a future unlisted host still asks.")
              .replaceAll("$HOSTS", net.hosts.join(", "))}
          </div>
        ) : null}
        {req.profile ? (
          <div className="mb-2 rounded-lg border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] px-2.5 py-2 text-[11px] leading-5 text-[var(--color-ink-dim)]">
            {req.profile.summary.map((line) => (
              <div key={line}>{line}</div>
            ))}
            {req.profile.warnings.map((line) => (
              <div key={line} className="text-[var(--color-warn)]">{line}</div>
            ))}
          </div>
        ) : null}
        {showTriggers ? (
          <div className="mb-2 font-mono text-[11px] text-[var(--color-ink-dim)]">
            {t("triggered by")}: {triggers!.join("  ·  ")}
          </div>
        ) : null}
        {req.alwaysProposal && req.alwaysProposal.rules.length > 0 ? (
          <div className="mb-2 font-mono text-[11px] text-[var(--color-ink-dim)]">
            {t("always grants")}: {req.alwaysProposal.rules.map(ruleDisplay).join("  ·  ")}
            {req.alwaysProposal.exact ? ` (${t("exact line only")})` : ""}
          </div>
        ) : null}
        {req.preview ? (
          <pre className="mb-2 max-h-72 overflow-auto rounded-lg border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] p-2.5 font-mono text-[11.5px] leading-5 whitespace-pre-wrap text-[var(--color-ink)]">
            {req.preview}
          </pre>
        ) : null}
        <pre className="max-h-64 overflow-auto rounded-lg border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] p-2.5 text-[11.5px] leading-5 whitespace-pre-wrap text-[var(--color-ink)]">
          {formatInput(req.input)}
        </pre>
        {feedbackMode ? (
          <div className="mt-3">
            <label className="mb-1 block text-[11px] text-[var(--color-ink-dim)]">
              {t("Deny and tell the model what to do instead")}
            </label>
            <textarea
              ref={feedbackRef}
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  onDecide(
                    feedback.trim().length > 0 ? { decision: "deny", feedback: feedback.trim() } : "deny",
                    req.requestId,
                  );
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setFeedbackMode(false);
                  setFeedback("");
                }
              }}
              rows={3}
              placeholder={t("e.g. don't edit that file, edit src/app.ts instead")}
              className="w-full rounded-lg border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] p-2 text-[12px] text-[var(--color-ink)] outline-none focus:border-[var(--color-warn)]"
            />
            <div className="mt-2 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setFeedbackMode(false);
                  setFeedback("");
                }}
                className="cp-btn-ghost"
              >
                {t("Cancel")}
              </button>
              <button
                type="button"
                onClick={() =>
                  onDecide(
                    feedback.trim().length > 0 ? { decision: "deny", feedback: feedback.trim() } : "deny",
                    req.requestId,
                  )
                }
                className="cp-btn-danger"
              >
                {t("Send feedback")}
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
            <button type="button" onClick={() => setFeedbackMode(true)} className="cp-btn-ghost">
              {t("Deny with feedback")}
            </button>
            <button
              type="button"
              onClick={() => onDecide({ decision: "abort" }, req.requestId)}
              title={t("Refuse this call and stop the whole turn")}
              className="cp-btn-ghost"
            >
              {t("Deny & stop")}
            </button>
            <button type="button" onClick={() => onDecide("deny", req.requestId)} className="cp-btn-danger">
              {t("Deny")}
            </button>
            {alwaysAvailable && !req.sandboxExpand && !req.sandboxEscalation ? (
              <button
                type="button"
                onClick={() => onDecide("always-project", req.requestId)}
                title={
                  net
                    ? t("Save $RULE to this project's permissions.allow").replaceAll("$RULE", req.alwaysProposal ? grantText! : net.rule)
                    : grantText
                      ? t("Save $RULE to the project config for future sessions").replaceAll("$RULE", grantText)
                      : t("Save this rule to the project config so it applies in future sessions")
                }
                className="cp-btn-ghost"
              >
                {net ? t("Always allow $HOST (project)").replaceAll("$HOST", netLabel!) : t("Always (project)")}
              </button>
            ) : null}
            {alwaysAvailable ? (
            <button
              type="button"
              onClick={() => onDecide("always", req.requestId)}
              title={
                req.sandboxExpand
                  ? t("Save this folder to sandbox.writablePaths for future sessions")
                  : req.sandboxEscalation
                    ? t("Remember this unsandboxed pattern for this session")
                    : modeSwitch
                      ? t("Auto-accept future mode suggestions this session")
                      : net
                        ? t("Allow every request to $HOST for the rest of this session").replaceAll(
                            "$HOST",
                            netLabel!,
                          )
                        : grantText
                          ? t("Don't ask again for $RULE — this session").replaceAll("$RULE", grantText) +
                            (req.alwaysProposal?.exact && req.alwaysProposal.why ? ` (${req.alwaysProposal.why})` : "")
                          : "Remember this command pattern for this session — other commands still ask"
              }
              className="cp-btn-ghost"
            >
              {req.sandboxExpand
                ? t("Always allow folder")
                : req.sandboxEscalation
                  ? t("Always allow unsandboxed")
                  : modeSwitch
                    ? t("Always switch")
                    : net
                      ? t("Allow $HOST this session").replaceAll("$HOST", netLabel!)
                      : t("Always allow")}
            </button>
            ) : null}
            <button ref={allowRef} type="button" onClick={() => onDecide("allow", req.requestId)} className="cp-btn-primary">
              <CheckIcon className="h-3 w-3" />
              {req.sandboxExpand
                ? t("Allow folder once")
                : modeSwitch
                  ? t("Switch once")
                  : t("Allow once")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
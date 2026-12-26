import type { PermissionResolution } from "@codepilot/core";
import { permissionTriggerLine } from "@codepilot/ui-kit";
import { useEffect, useRef, useState } from "react";
import { t } from "../../i18n.js";
import { localizePermissionReason } from "../../permissionReason.js";
import type { PendingPermission } from "../../protocol/client.js";
import { CheckIcon } from "../Icons.js";
import { formatInput } from "./Steps.js";
import { TrackRow } from "./Track.js";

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
  const [moreOpen, setMoreOpen] = useState(false);
  const feedbackRef = useRef<HTMLTextAreaElement>(null);
  const modeSwitch = isModeSwitchRequest(req);
  // Domain-gated web_fetch / web_search: once, session, project, and global.
  const net = req.networkDomain;
  const netHostCount = net?.hosts.length ?? 0;
  const netLabel = net
    ? netHostCount > 1
      ? t("{count} listed hosts").replaceAll("{count}", String(netHostCount))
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
    <div className="animate-fade-in mx-1 my-2 rounded-[14px] bg-[var(--color-surface)] px-3 py-2 shadow-[0_1px_8px_rgb(0_0_0/0.06)]">
      <TrackRow glyph="◆" signal dash>
        <div className="sr-only">{t("Permission required")}</div>
      </TrackRow>
      <TrackRow signal dash>
        <div className="py-1 pr-1">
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
            {t("{host} has {n} backup hosts — always covers all {total}; any other host still asks")
              .replaceAll("{host}", net.host)
              .replaceAll("{n}", String(netHostCount - 1))
              .replaceAll("{total}", String(netHostCount))}
          </div>
        ) : null}
        {req.profile ? (
          <div className="mb-2 rounded-sm bg-[var(--color-surface-sunken)] px-2.5 py-2 text-[11px] leading-5 text-[var(--color-ink-dim)]">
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
          <pre className="mb-2 max-h-72 overflow-auto rounded-[10px] bg-[var(--color-surface-sunken)] p-2.5 font-mono text-[12px] leading-5 whitespace-pre-wrap text-[var(--color-ink)]">
            {req.preview}
          </pre>
        ) : null}
        <pre className="max-h-64 overflow-auto rounded-[10px] bg-[var(--color-surface-sunken)] p-2.5 font-mono text-[12px] leading-5 whitespace-pre-wrap text-[var(--color-ink)]">
          {formatInput(req.input)}
        </pre>
        {!feedbackMode ? (
          <div className="mt-2 flex justify-end">
            <button
              ref={allowRef}
              type="button"
              onClick={() => onDecide("allow", req.requestId)}
              className="inline-flex items-center gap-1 rounded-full bg-[var(--color-accent-strong)] px-3 py-1 text-[12px] font-medium text-[var(--color-accent-fg)] hover:bg-[var(--color-accent)]"
            >
              <CheckIcon className="h-3 w-3" />
              {req.sandboxExpand
                ? t("Allow folder once")
                : modeSwitch
                  ? t("Switch once")
                  : t("Allow once")}
            </button>
          </div>
        ) : null}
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
              className="w-full rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] p-2 text-[12px] text-[var(--color-ink)] outline-none focus:border-[var(--color-warn)]"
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
          <div className="mt-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 text-[12px] text-[var(--color-warn)]">
                ⚠ {modeSwitch ? t("Switch collaboration mode?") : t("Run these commands?")}
              </span>
              <button type="button" onClick={() => onDecide("deny", req.requestId)} className="cp-btn">
                {t("Deny")}
              </button>
              {alwaysAvailable && req.sandboxEscalation ? (
                <button
                  type="button"
                  onClick={() => onDecide("always", req.requestId)}
                  title={t("Remember this unsandboxed pattern for this session")}
                  className="inline-flex items-center justify-center gap-1.5 rounded-sm bg-[var(--color-ink)] px-3 py-1.5 text-[12px] font-medium text-[var(--color-bg)] hover:opacity-90"
                >
                  {t("Always allow unsandboxed")}
                </button>
              ) : null}
              {alwaysAvailable && !req.sandboxEscalation ? (
                <>
                  <button
                    type="button"
                    onClick={() => onDecide("always-project", req.requestId)}
                    title={
                      req.sandboxExpand
                        ? t("Save this folder to the project sandbox.writablePaths")
                        : modeSwitch
                          ? t("Save auto-accept mode suggestions to the project config")
                          : net
                            ? t("Save {rule} to this project's permissions.allow").replaceAll("{rule}", req.alwaysProposal ? grantText! : net.rule)
                            : grantText
                              ? t("Save {rule} to the project config for future sessions").replaceAll("{rule}", grantText)
                              : t("Save this rule to the project config so it applies in future sessions")
                    }
                    className="inline-flex items-center justify-center gap-1.5 rounded-sm bg-[var(--color-ink)] px-3 py-1.5 text-[12px] font-medium text-[var(--color-bg)] hover:opacity-90"
                  >
                    {req.sandboxExpand
                      ? t("Always allow folder (project)")
                      : modeSwitch
                        ? t("Always switch (project)")
                        : net
                          ? t("Always allow {host} (project)").replaceAll("{host}", netLabel!)
                          : t("Always (project)")}
                  </button>
                  <button
                    type="button"
                    onClick={() => onDecide("always-user", req.requestId)}
                    title={
                      req.sandboxExpand
                        ? t("Save this folder to the global sandbox.writablePaths")
                        : modeSwitch
                          ? t("Save auto-accept mode suggestions to the global user config")
                          : net
                            ? t("Save {rule} to the global permissions.allow").replaceAll("{rule}", req.alwaysProposal ? grantText! : net.rule)
                            : grantText
                              ? t("Save {rule} to the global user config for future sessions").replaceAll("{rule}", grantText)
                              : t("Save this rule to the global user config so it applies in every project")
                    }
                    className="cp-btn"
                  >
                    {req.sandboxExpand
                      ? t("Always allow folder (global)")
                      : modeSwitch
                        ? t("Always switch (global)")
                        : net
                          ? t("Always allow {host} (global)").replaceAll("{host}", netLabel!)
                          : t("Always (global)")}
                  </button>
                </>
              ) : null}
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setMoreOpen((v) => !v)}
                  className="cp-btn-ghost"
                  aria-expanded={moreOpen}
                >
                  {t("More")}
                </button>
                {moreOpen ? (
                  <div className="absolute right-0 z-10 mt-1 flex min-w-44 flex-col gap-1 rounded-sm border border-[var(--color-edge)] bg-[var(--color-surface-raised)] p-1 shadow-sm">
                    <button
                      type="button"
                      onClick={() => {
                        setMoreOpen(false);
                        setFeedbackMode(true);
                      }}
                      className="rounded-sm px-2 py-1 text-left text-[12px] text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
                    >
                      {t("Deny with feedback")}
                    </button>
                    <button
                      type="button"
                      onClick={() => onDecide({ decision: "abort" }, req.requestId)}
                      title={t("Refuse this call and stop the whole turn")}
                      className="rounded-sm px-2 py-1 text-left text-[12px] text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
                    >
                      {t("Deny & stop")}
                    </button>
                    {alwaysAvailable && !req.sandboxEscalation ? (
                      <button
                        type="button"
                        onClick={() => onDecide("always", req.requestId)}
                        title={
                          req.sandboxExpand
                            ? t("Allow this folder for the rest of this session")
                            : modeSwitch
                              ? t("Auto-accept future mode suggestions this session")
                              : net
                                ? t("Allow every request to {host} for the rest of this session").replaceAll(
                                    "{host}",
                                    netLabel!,
                                  )
                                : grantText
                                  ? t("Don't ask again for {rule} — this session").replaceAll("{rule}", grantText) +
                                    (req.alwaysProposal?.exact && req.alwaysProposal.why ? ` (${req.alwaysProposal.why})` : "")
                                  : t("Remember this command pattern for this session — other commands still ask")
                        }
                        className="rounded-sm px-2 py-1 text-left text-[12px] text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
                      >
                        {req.sandboxExpand
                          ? t("Always allow folder this session")
                          : modeSwitch
                            ? t("Always switch")
                            : net
                              ? t("Allow {host} this session").replaceAll("{host}", netLabel!)
                              : t("Always this session")}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
            <div className="mt-1.5 text-[11px] text-[var(--color-ink-faint)]">{t("Waiting for approval")}</div>
          </div>
        )}
        </div>
      </TrackRow>
    </div>
  );
}
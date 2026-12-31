// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
import type { PermissionResolution } from "@codepilot/core";
import {
  buildUnifiedRows,
  parseUnifiedPreview,
  permissionPluginSourceCopy,
  permissionProfileCopy,
  permissionTriggerLine,
  sandboxEscalationAlwaysAllowCopy,
  sandboxEscalationRememberTitleCopy,
} from "@codepilot/ui-kit";
import { useEffect, useRef, useState } from "react";
import { t } from "../../i18n.js";
import { localizePermissionReason } from "../../permissionReason.js";
import type { PendingPermission } from "../../protocol/client.js";
import { AlertIcon, CheckIcon, ClockIcon, FolderIcon, GlobeIcon, MoreHorizontalIcon, ShieldIcon, TerminalIcon, XIcon } from "../Icons.js";
import { formatInput } from "./Steps.js";
import { TrackRow } from "./Track.js";

/**
 * Tool approval, rendered at the end of the transcript (not a modal) so the
 * user can still scroll and read what led to the request. The command is
 * shown verbatim and untruncated: approving something you cannot fully read
 * is exactly what this card exists to prevent.
 */
function PreviewDiff({ preview }: { preview: string }): React.ReactElement {
  const model = parseUnifiedPreview(preview);
  if (!model.lines.some((line) => line.kind === "add" || line.kind === "remove")) {
    return (
      <pre className="mb-2 max-h-72 overflow-auto rounded-[10px] bg-[var(--color-surface-sunken)] p-2.5 font-mono text-[12px] leading-5 whitespace-pre-wrap text-[var(--color-ink)]">
        {preview}
      </pre>
    );
  }
  return (
    <pre className="mb-2 max-h-72 overflow-auto rounded-[10px] bg-[var(--color-surface-sunken)] p-2.5 font-mono text-[12px] leading-5">
      {buildUnifiedRows(model).map((row, i) => {
        const line = row.line;
        const tone =
          line.kind === "add"
            ? "bg-[var(--color-add-dim)] text-[var(--color-add)]"
            : line.kind === "remove"
              ? "bg-[var(--color-remove-dim)] text-[var(--color-remove)]"
              : line.kind === "meta"
                ? "text-[var(--color-ink-faint)]"
                : "text-[var(--color-ink-dim)]";
        return (
          <div key={i} className={tone}>
            <span className="select-none opacity-60">{row.prefix}</span>
            {line.spans.map((span, si) => (
              <span key={si} className={span.kind === "add" ? "bg-[var(--color-add)]/20" : span.kind === "del" ? "bg-[var(--color-remove)]/20" : undefined}>
                {span.text === "" ? "\u00a0" : span.text}
              </span>
            ))}
          </div>
        );
      })}
    </pre>
  );
}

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

function commandText(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const command = (input as { command?: unknown }).command;
  return typeof command === "string" ? command : undefined;
}

function commandMeta(input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const o = input as Record<string, unknown>;
  const meta: string[] = [];
  if (typeof o.timeout === "number") meta.push(`timeout: ${o.timeout}ms`);
  if (typeof o.cwd === "string" && o.cwd.trim()) meta.push(`cwd: ${o.cwd}`);
  if (o.run_in_background === true) meta.push("background");
  if (o.tty === true) meta.push("tty");
  return meta;
}

function HeaderIcon({ req, modeSwitch }: { req: PendingPermission; modeSwitch: boolean }): React.ReactElement {
  const cls = "h-3.5 w-3.5";
  if (req.sandboxEscalation) return <ShieldIcon className={cls} />;
  if (req.sandboxExpand) return <FolderIcon className={cls} />;
  if (req.networkDomain) return <GlobeIcon className={cls} />;
  if (modeSwitch) return <AlertIcon className={cls} />;
  if (commandText(req.input) !== undefined) return <TerminalIcon className={cls} />;
  return <ShieldIcon className={cls} />;
}

function PermissionDetails({
  req,
  command,
  meta,
  net,
  netHostCount,
  triggerText,
}: {
  req: PendingPermission;
  command: string | undefined;
  meta: string[];
  net: PendingPermission["networkDomain"];
  netHostCount: number;
  triggerText: string | undefined;
}): React.ReactElement {
  const triggerLine = req.provenance ? permissionTriggerLine(req.provenance) : undefined;
  const profileCopy = req.profile ? permissionProfileCopy(req.profile) : undefined;
  return (
    <div className="py-1 pr-2 pb-2.5">
      {req.sandboxEscalation ? (
        <div className="mb-2 inline-flex items-center gap-1.5 rounded-full border border-[var(--color-warn)]/30 bg-[var(--color-warn-dim)] px-2 py-0.5 text-[11px] font-medium text-[var(--color-warn)]">
          <ShieldIcon className="h-3 w-3" />
          {t("Sandbox permission request")}
        </div>
      ) : null}
      {req.pluginName ? <div className="mb-2 text-[12px] leading-5 text-[var(--color-ink-dim)]">{permissionPluginSourceCopy(req.pluginName)}</div> : null}
      {req.toolName ? (
        <div className="mb-2 flex items-center gap-1.5 text-[12px] leading-5 text-[var(--color-ink-dim)]">
          <ShieldIcon className="h-3 w-3 shrink-0" />
          <span>{t("Tool")}:</span>
          <span className="font-mono text-[var(--color-ink)]">{req.toolName}</span>
        </div>
      ) : null}
      {req.reason && <div className="mb-2 text-[12px] leading-5 text-[var(--color-ink-dim)]">{localizePermissionReason(req.reason)}</div>}
      {triggerLine ? <div className="mb-2 text-[12px] text-[var(--color-ink-dim)]">{triggerLine}</div> : null}
      {net && netHostCount > 1 ? (
        <div className="mb-2 text-[12px] text-[var(--color-ink-dim)]">
          {t("{host} has {n} backup hosts — always covers all {total}; any other host still asks")
            .replaceAll("{host}", net.host)
            .replaceAll("{n}", String(netHostCount - 1))
            .replaceAll("{total}", String(netHostCount))}
        </div>
      ) : null}
      {profileCopy ? (
        <div className="mb-2 rounded-[10px] bg-[var(--color-surface-sunken)] px-2.5 py-2 text-[11px] leading-5 text-[var(--color-ink-dim)]">
          {profileCopy.summary.map((line) => (
            <div key={line}>{line}</div>
          ))}
          {profileCopy.warnings.map((line) => (
            <div key={line} className="text-[var(--color-warn)]">
              {line}
            </div>
          ))}
        </div>
      ) : null}
      {triggerText !== undefined ? (
        <div className="mb-2 font-mono text-[11px] text-[var(--color-ink-dim)]">
          {t("triggered by")}: {triggerText}
        </div>
      ) : null}
      {req.alwaysProposal && req.alwaysProposal.rules.length > 0 ? (
        <div className="mb-2 font-mono text-[11px] text-[var(--color-ink-dim)]">
          {t("always grants")}: {req.alwaysProposal.rules.map(ruleDisplay).join("  ·  ")}
          {req.alwaysProposal.exact ? ` (${t("exact line only")})` : req.alwaysProposal.why ? ` (${t(req.alwaysProposal.why)})` : ""}
        </div>
      ) : null}
      {req.preview ? <PreviewDiff preview={req.preview} /> : null}
      <div className="overflow-hidden rounded-[10px] border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)]">
        {command !== undefined ? (
          <div className="flex items-center gap-1.5 border-b border-[var(--color-edge-subtle)] px-2.5 py-1.5 text-[11px] text-[var(--color-ink-faint)]">
            <TerminalIcon className="h-3 w-3" />
            <span>{t("Terminal")}</span>
          </div>
        ) : null}
        <pre className="max-h-64 overflow-auto p-2.5 font-mono text-[12px] leading-5 whitespace-pre-wrap text-[var(--color-ink)]">
          {command !== undefined ? command : formatInput(req.input)}
        </pre>
        {meta.length > 0 ? (
          <div className="flex flex-wrap gap-1.5 border-t border-[var(--color-edge-subtle)] px-2.5 py-1.5">
            {meta.map((item) => (
              <span key={item} className="rounded-full bg-[var(--color-surface)] px-2 py-0.5 font-mono text-[10px] text-[var(--color-ink-faint)]">
                {item}
              </span>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function FeedbackForm({
  req,
  feedback,
  feedbackRef,
  onFeedbackChange,
  onCancel,
  onDecide,
}: {
  req: PendingPermission;
  feedback: string;
  feedbackRef: React.RefObject<HTMLTextAreaElement>;
  onFeedbackChange(value: string): void;
  onCancel(): void;
  onDecide(resolution: PermissionResolution, requestId?: string): void;
}): React.ReactElement {
  const sendFeedback = (): void => {
    onDecide(feedback.trim().length > 0 ? { decision: "deny", feedback: feedback.trim() } : "deny", req.requestId);
  };
  return (
    <div className="mt-3">
      <label className="mb-1 block text-[11px] text-[var(--color-ink-dim)]">{t("Deny and tell the model what to do instead")}</label>
      <textarea
        ref={feedbackRef}
        aria-label={t("Deny and tell the model what to do instead")}
        value={feedback}
        onChange={(e) => onFeedbackChange(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            sendFeedback();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          }
        }}
        rows={3}
        placeholder={t("e.g. don't edit that file, edit src/app.ts instead")}
        className="w-full rounded-[8px] border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] p-2 text-[12px] text-[var(--color-ink)] outline-none focus:border-[var(--color-warn)]"
      />
      <div className="mt-2 flex items-center justify-end gap-2">
        <button type="button" onClick={onCancel} className="cp-btn-ghost">
          {t("Cancel")}
        </button>
        <button type="button" onClick={sendFeedback} className="cp-btn-danger">
          {t("Send feedback")}
        </button>
      </div>
    </div>
  );
}

const alwaysMenuItemClass =
  "rounded-[8px] px-2 py-1.5 text-left text-[12px] text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]";

function AlwaysButtons({
  req,
  modeSwitch,
  net,
  netLabel,
  grantText,
  alwaysAvailable,
  onDecide,
}: {
  req: PendingPermission;
  modeSwitch: boolean;
  net: PendingPermission["networkDomain"];
  netLabel: string | undefined;
  grantText: string | undefined;
  alwaysAvailable: boolean;
  onDecide(resolution: PermissionResolution, requestId?: string): void;
}): React.ReactElement | null {
  if (!alwaysAvailable) return null;
  if (req.sandboxEscalation) {
    return (
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
        <button
          type="button"
          onClick={() => onDecide("always", req.requestId)}
          title={sandboxEscalationRememberTitleCopy(req.sandboxEscalationScope)}
          className="cp-btn"
        >
          <ShieldIcon className="h-3 w-3" />
          {sandboxEscalationAlwaysAllowCopy(req.sandboxEscalationScope)}
        </button>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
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
        className="cp-btn"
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
        className="cp-btn-ghost"
      >
        {req.sandboxExpand
          ? t("Always allow folder (global)")
          : modeSwitch
            ? t("Always switch (global)")
            : net
              ? t("Always allow {host} (global)").replaceAll("{host}", netLabel!)
              : t("Always (global)")}
      </button>
    </div>
  );
}

function SessionAlwaysMenuItem({
  req,
  modeSwitch,
  net,
  netLabel,
  grantText,
  onDecide,
}: {
  req: PendingPermission;
  modeSwitch: boolean;
  net: PendingPermission["networkDomain"];
  netLabel: string | undefined;
  grantText: string | undefined;
  onDecide(resolution: PermissionResolution, requestId?: string): void;
}): React.ReactElement {
  return (
    <button
      type="button"
      onClick={() => onDecide("always", req.requestId)}
      title={
        req.sandboxExpand
          ? t("Allow this folder for the rest of this session")
          : modeSwitch
            ? t("Auto-accept future mode suggestions this session")
            : net
              ? t("Allow every request to {host} for the rest of this session").replaceAll("{host}", netLabel!)
              : grantText
                ? t("Don't ask again for {rule} — this session").replaceAll("{rule}", grantText) +
                  (req.alwaysProposal?.why ? ` (${t(req.alwaysProposal.why)})` : "")
                : t("Remember this command pattern for this session — other commands still ask")
      }
      className={alwaysMenuItemClass}
    >
      {req.sandboxExpand
        ? t("Always allow folder this session")
        : modeSwitch
          ? t("Always switch")
          : net
            ? t("Allow {host} this session").replaceAll("{host}", netLabel!)
            : t("Always this session")}
    </button>
  );
}

function MoreMenu({
  req,
  modeSwitch,
  net,
  netLabel,
  grantText,
  alwaysAvailable,
  moreRef,
  moreOpen,
  onToggleMore,
  onStartFeedback,
  onDecide,
}: {
  req: PendingPermission;
  modeSwitch: boolean;
  net: PendingPermission["networkDomain"];
  netLabel: string | undefined;
  grantText: string | undefined;
  alwaysAvailable: boolean;
  moreRef: React.RefObject<HTMLDivElement>;
  moreOpen: boolean;
  onToggleMore(): void;
  onCloseMore(): void;
  onStartFeedback(): void;
  onDecide(resolution: PermissionResolution, requestId?: string): void;
}): React.ReactElement {
  return (
    <div className="relative" ref={moreRef}>
      <button
        type="button"
        onClick={onToggleMore}
        className="inline-flex h-8 w-8 items-center justify-center rounded-[8px] border border-[var(--color-edge)] text-[var(--color-ink-dim)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
        aria-expanded={moreOpen}
        aria-label={t("More")}
        title={t("More")}
      >
        <MoreHorizontalIcon className="h-3.5 w-3.5" />
      </button>
      {moreOpen ? (
        <div className="absolute right-0 bottom-full z-20 mb-1 flex min-w-44 flex-col gap-0.5 rounded-[10px] border border-[var(--color-edge)] bg-[var(--color-surface-raised)] p-1 shadow-[0_8px_24px_rgb(0_0_0/0.28)]">
          <button type="button" onClick={onStartFeedback} className={alwaysMenuItemClass}>
            {t("Deny with feedback")}
          </button>
          <button
            type="button"
            onClick={() => onDecide({ decision: "abort" }, req.requestId)}
            title={t("Refuse this call and stop the whole turn")}
            className={alwaysMenuItemClass}
          >
            {t("Deny & stop")}
          </button>
          {alwaysAvailable && !req.sandboxEscalation ? (
            <SessionAlwaysMenuItem req={req} modeSwitch={modeSwitch} net={net} netLabel={netLabel} grantText={grantText} onDecide={onDecide} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function DecisionActions({
  req,
  modeSwitch,
  net,
  netLabel,
  grantText,
  alwaysAvailable,
  denyRef,
  moreRef,
  moreOpen,
  onToggleMore,
  onCloseMore,
  onStartFeedback,
  onDecide,
}: {
  req: PendingPermission;
  modeSwitch: boolean;
  net: PendingPermission["networkDomain"];
  netLabel: string | undefined;
  grantText: string | undefined;
  alwaysAvailable: boolean;
  denyRef: React.RefObject<HTMLButtonElement>;
  moreRef: React.RefObject<HTMLDivElement>;
  moreOpen: boolean;
  onToggleMore(): void;
  onCloseMore(): void;
  onStartFeedback(): void;
  onDecide(resolution: PermissionResolution, requestId?: string): void;
}): React.ReactElement {
  const heading = modeSwitch
    ? t("Switch collaboration mode?")
    : commandText(req.input) !== undefined
      ? t("Run these commands?")
      : req.toolName.startsWith("browser_")
        ? t("Allow this browser action?")
        : t("Allow this tool call?");
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--color-edge-subtle)] py-2 pr-2.5">
      <div className="flex min-w-0 items-center gap-1.5 text-[12px] leading-4 text-[var(--color-warn)]">
        <AlertIcon className="h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 break-words">{heading}</span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
        <AlwaysButtons
          req={req}
          modeSwitch={modeSwitch}
          net={net}
          netLabel={netLabel}
          grantText={grantText}
          alwaysAvailable={alwaysAvailable}
          onDecide={onDecide}
        />
        <div className="inline-flex items-center gap-1.5">
          <button ref={denyRef} type="button" onClick={() => onDecide("deny", req.requestId)} className="cp-btn-danger">
            <XIcon className="h-3 w-3" />
            {t("Deny")}
          </button>
          <button type="button" onClick={() => onDecide("allow", req.requestId)} className="cp-btn-primary border border-transparent">
            <CheckIcon className="h-3 w-3" />
            {req.sandboxExpand ? t("Allow folder once") : modeSwitch ? t("Switch once") : t("Allow once")}
          </button>
          <MoreMenu
            req={req}
            modeSwitch={modeSwitch}
            net={net}
            netLabel={netLabel}
            grantText={grantText}
            alwaysAvailable={alwaysAvailable}
            moreRef={moreRef}
            moreOpen={moreOpen}
            onToggleMore={onToggleMore}
            onCloseMore={onCloseMore}
            onStartFeedback={onStartFeedback}
            onDecide={onDecide}
          />
        </div>
      </div>
    </div>
  );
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
  const denyRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLDivElement>(null);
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
  const netLabel = net ? (netHostCount > 1 ? t("{count} listed hosts").replaceAll("{count}", String(netHostCount)) : net.host) : undefined;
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
  const wholeCommand = commandText(req.input)?.trim() ?? "";
  const showTriggers = triggers && triggers.length > 0 && !(triggers.length === 1 && triggers[0]!.trim() === wholeCommand);
  const triggerText = showTriggers ? triggers!.join("  ·  ") : undefined;
  const command = commandText(req.input);
  const meta = commandMeta(req.input);
  useEffect(() => {
    if (autoFocus) denyRef.current?.focus();
  }, [autoFocus]);
  useEffect(() => {
    if (feedbackMode) feedbackRef.current?.focus();
  }, [feedbackMode]);
  useEffect(() => {
    setMoreOpen(false);
    setFeedbackMode(false);
    setFeedback("");
  }, []);
  useEffect(() => {
    if (!moreOpen) return;
    const onPointer = (event: MouseEvent) => {
      if (!moreRef.current?.contains(event.target as Node)) setMoreOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMoreOpen(false);
    };
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [moreOpen]);
  return (
    <div
      role="group"
      aria-label={t("Permission required")}
      className="animate-fade-in mx-1 my-2 rounded-[14px] border border-[var(--color-edge-subtle)] bg-[var(--color-surface)] shadow-[0_1px_8px_rgb(0_0_0/0.06)]"
    >
      <TrackRow glyph="◆" signal dash glyphTop={14}>
        <div className="flex items-center gap-2 py-2 pr-2.5">
          <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] bg-[var(--color-signal-dim)] text-[var(--color-signal)]">
            <HeaderIcon req={req} modeSwitch={modeSwitch} />
          </span>
          <div className="min-w-0 flex-1 text-[13px] font-semibold tracking-tight text-[var(--color-signal)]">{t("Permission required")}</div>
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--color-warn-dim)] px-2 py-0.5 text-[11px] text-[var(--color-warn)]">
            <ClockIcon className="h-3 w-3" />
            {t("Waiting for approval")}
          </span>
        </div>
      </TrackRow>
      <TrackRow signal dash>
        {feedbackMode ? (
          <>
            <PermissionDetails req={req} command={command} meta={meta} net={net} netHostCount={netHostCount} triggerText={triggerText} />
            <FeedbackForm
              req={req}
              feedback={feedback}
              feedbackRef={feedbackRef}
              onFeedbackChange={setFeedback}
              onCancel={() => {
                setFeedbackMode(false);
                setFeedback("");
              }}
              onDecide={onDecide}
            />
          </>
        ) : (
          <>
            <DecisionActions
              req={req}
              modeSwitch={modeSwitch}
              net={net}
              netLabel={netLabel}
              grantText={grantText}
              alwaysAvailable={alwaysAvailable}
              denyRef={denyRef}
              moreRef={moreRef}
              moreOpen={moreOpen}
              onToggleMore={() => setMoreOpen((v) => !v)}
              onCloseMore={() => setMoreOpen(false)}
              onStartFeedback={() => {
                setMoreOpen(false);
                setFeedbackMode(true);
              }}
              onDecide={onDecide}
            />
            <PermissionDetails req={req} command={command} meta={meta} net={net} netHostCount={netHostCount} triggerText={triggerText} />
          </>
        )}
      </TrackRow>
    </div>
  );
}

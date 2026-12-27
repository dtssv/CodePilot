/** Localize engine permission-reason strings. The engine emits stable English
 * templates; every client translates the known fragments through the shared
 * locale table so approval cards phrase the same reason identically. */
import { t } from "./locale.js";

/** Longer / more specific fragments first. */
const FRAGMENTS: string[] = [
  " SANDBOX ESCALATION: this command will run WITHOUT the OS sandbox (full host access for this one command).",
  " NETWORK: the search query goes to one of these providers — a fallback is contacted only when the earlier provider fails: ",
  " NETWORK DOMAIN: ",
  "Write path is outside the sandbox writable roots. Allow once adds “",
  "” for this session; Always allow (project) or (global) also saves it to sandbox.writablePaths. ",
  " GIT METADATA: writing under ",
  " can corrupt history or plant a hook; use `git` subcommands instead.",
  " SENSITIVE PATH: writing under ",
  " (system/credential location).",
  " DANGEROUS: ",
  " Reason: ",
  "Stop a background shell job (SIGTERM).",
  "Send input to a background shell job's stdin.",
  "memory_write (scope=user, cross-repo): durable note will apply in other projects too.",
  "memory_write (scope=project): durable note for this project only.",
];

const TEMPLATES: Array<{ re: RegExp; fill: (m: RegExpMatchArray) => string }> = [
  {
    re: /^Tool (.+?) will execute a shell command\./,
    fill: (m) => t("Tool $TOOL will execute a shell command.").replaceAll("$TOOL", m[1]!),
  },
  {
    re: /^Tool (.+?) will modify files\./,
    fill: (m) => t("Tool $TOOL will modify files.").replaceAll("$TOOL", m[1]!),
  },
  {
    re: /^Tool (.+?) will access the network\./,
    fill: (m) => t("Tool $TOOL will access the network.").replaceAll("$TOOL", m[1]!),
  },
  {
    re: /^Tool (.+?) requires permission\./,
    fill: (m) => t("Tool $TOOL requires permission.").replaceAll("$TOOL", m[1]!),
  },
  {
    re: /^Read-only tool \((.+?)\)/,
    fill: (m) => t("Read-only tool ($TOOL)").replaceAll("$TOOL", m[1]!),
  },
  {
    re: /^Apply patch to (\d+) file\(s\):\n/,
    fill: (m) => `${t("Apply patch to $N file(s):").replaceAll("$N", m[1]!)}\n`,
  },
  {
    re: /^Stop background job (\S+)( \([^)]+\))?: (.+)$/s,
    fill: (m) =>
      t("Stop background job $JOB$STATUS: $CMD")
        .replaceAll("$JOB", m[1]!)
        .replaceAll("$STATUS", m[2] ?? "")
        .replaceAll("$CMD", m[3]!),
  },
  {
    re: /^Send stdin to background job (\S+)( \([^)]+\))?: (.+)$/s,
    fill: (m) =>
      t("Send stdin to background job $JOB$STATUS: $CMD")
        .replaceAll("$JOB", m[1]!)
        .replaceAll("$STATUS", m[2] ?? "")
        .replaceAll("$CMD", m[3]!),
  },
  {
    re: /^Read output of background job (\S+)( \([^)]+\))?: (.+)$/s,
    fill: (m) =>
      t("Read output of background job $JOB$STATUS: $CMD")
        .replaceAll("$JOB", m[1]!)
        .replaceAll("$STATUS", m[2] ?? "")
        .replaceAll("$CMD", m[3]!),
  },
  {
    re: /^Switch collaboration mode to (\S+)\. Allow once = this switch; Always allow = auto-accept future mode suggestions\.(?:\s*(.*))?$/s,
    fill: (m) => {
      const base = t("Switch collaboration mode to $MODE. Allow once = this switch; Always allow = auto-accept future mode suggestions.").replaceAll(
        "$MODE",
        m[1]!,
      );
      const detail = (m[2] ?? "").trim();
      return detail ? `${base} ${detail}` : base;
    },
  },
  {
    re: /^Approve plan and switch to agent mode\.?$/,
    fill: () => t("Approve plan and switch to agent mode."),
  },
  {
    re: /^Approve plan and switch to agent mode:\n([\s\S]*)$/,
    fill: (m) => `${t("Approve plan and switch to agent mode:")}\n${m[1]!}`,
  },
  {
    re: / \(unknown job ([^)]+)\)$/,
    fill: (m) => t(" (unknown job $ID)").replaceAll("$ID", m[1]!),
  },
];

const SCOPED_ESCALATION_PATTERNS: Array<{ re: RegExp; fill: (m: RegExpMatchArray) => string }> = [
  {
    re: / SANDBOX ESCALATION: this command will retry with network access widened(?: for ([^;]+))?; filesystem writes stay confined to the sandbox\./g,
    fill: (m) =>
      t(" SANDBOX ESCALATION: this command will retry with network access widened$HOSTS; filesystem writes stay confined to the sandbox.").replaceAll(
        "$HOSTS",
        m[1] ? t(" for $HOSTS").replaceAll("$HOSTS", m[1]) : "",
      ),
  },
  {
    re: / SANDBOX ESCALATION: this command will retry with write access opened for ([^;]+); other writes stay confined to the sandbox\./g,
    fill: (m) =>
      t(" SANDBOX ESCALATION: this command will retry with write access opened for $PATHS; other writes stay confined to the sandbox.").replaceAll(
        "$PATHS",
        m[1]!,
      ),
  },
  {
    re: / SANDBOX ESCALATION: this command will retry with host reads reopened; filesystem writes stay confined to the sandbox\./g,
    fill: () => t(" SANDBOX ESCALATION: this command will retry with host reads reopened; filesystem writes stay confined to the sandbox."),
  },
  {
    re: / SANDBOX ESCALATION: this command will retry with the failed sandbox fence widened for this one command\./g,
    fill: () => t(" SANDBOX ESCALATION: this command will retry with the failed sandbox fence widened for this one command."),
  },
];

export function localizePermissionReason(reason: string): string {
  if (!reason) return reason;
  let out = reason;
  for (const { re, fill } of TEMPLATES) {
    const m = out.match(re);
    if (!m) continue;
    out = out.replace(re, fill(m));
    break;
  }
  for (const { re, fill } of SCOPED_ESCALATION_PATTERNS) {
    out = out.replace(re, (...args) => fill(args as unknown as RegExpMatchArray));
  }
  for (const en of FRAGMENTS) {
    if (out.includes(en)) out = out.split(en).join(t(en));
  }
  return out;
}

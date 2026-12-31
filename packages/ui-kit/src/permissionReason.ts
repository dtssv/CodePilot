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

const SCHEDULED_SHELL_REASON =
  "Create a scheduled shell automation. The exact command and working directory are approval-bound; " +
  "future edits must be approved again, and execution runs sandboxed without secret environment variables.";

const GIT_CONFIG_REASON = " GIT CONFIG: this changes repository configuration that can select hooks or helper commands.";

const CODE_MODE_OPAQUE_SUMMARY = "dynamic or obfuscated calls; always-allow is unavailable for this script";

function localizeCodeModeEffects(summary: string): string {
  return summary
    .split(", ")
    .map((part) => {
      if (part === "none (pure computation)") return t("none (pure computation)");
      const network = /^network \((.+)\)$/.exec(part);
      if (network) return `${t("network")}（${network[1]}）`;
      return t(part);
    })
    .join("、");
}

function localizeUploadWhy(why: string): string {
  const sendsData = /^(curl|wget) (\S+) sends local data$/.exec(why);
  if (sendsData) return t("$TOOL $FLAG sends local data").replaceAll("$TOOL", sendsData[1]!).replaceAll("$FLAG", sendsData[2]!);
  if (why === "wget -e sets a request body") return t("wget -e sets a request body");
  const moves = /^(scp|sftp) moves files to or from a remote host$/.exec(why);
  if (moves) return t("$TOOL moves files to or from a remote host").replaceAll("$TOOL", moves[1]!);
  const channel = /^(ssh|nc|ncat|netcat|socat) opens a channel to a remote host$/.exec(why);
  if (channel) return t("$TOOL opens a channel to a remote host").replaceAll("$TOOL", channel[1]!);
  if (why === "rsync with a remote source or destination") return t("rsync with a remote source or destination");
  if (why === "curl/wget with upload flags (unparsed command)") return t("curl/wget with upload flags (unparsed command)");
  return why;
}

const TEMPLATES: Array<{ re: RegExp; fill: (m: RegExpMatchArray) => string }> = [
  {
    re: new RegExp(`^${SCHEDULED_SHELL_REASON.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
    fill: () => t(SCHEDULED_SHELL_REASON),
  },
  {
    re: /^click on submit control (.+?) — form submission is never pre-approvable$/,
    fill: (m) => t("click on submit control $TARGET — form submission is never pre-approvable").replaceAll("$TARGET", m[1]!),
  },
  {
    re: /^fill on submit control (.+?) — form submission is never pre-approvable$/,
    fill: (m) => t("fill on submit control $TARGET — form submission is never pre-approvable").replaceAll("$TARGET", m[1]!),
  },
  {
    re: /^click into password field (.+?) — credentials are never pre-approvable$/,
    fill: (m) => t("click into password field $TARGET — credentials are never pre-approvable").replaceAll("$TARGET", m[1]!),
  },
  {
    re: /^fill into password field (.+?) — credentials are never pre-approvable$/,
    fill: (m) => t("fill into password field $TARGET — credentials are never pre-approvable").replaceAll("$TARGET", m[1]!),
  },
  {
    re: /^click into payment field (.+?) — card data entry is never pre-approvable$/,
    fill: (m) => t("click into payment field $TARGET — card data entry is never pre-approvable").replaceAll("$TARGET", m[1]!),
  },
  {
    re: /^fill into payment field (.+?) — card data entry is never pre-approvable$/,
    fill: (m) => t("fill into payment field $TARGET — card data entry is never pre-approvable").replaceAll("$TARGET", m[1]!),
  },
  {
    re: /^arbitrary JavaScript in a live page — browser\.evaluate is set to "ask" in config$/,
    fill: () => t('arbitrary JavaScript in a live page — browser.evaluate is set to "ask" in config'),
  },
  {
    re: /^Tool code_mode will run a JavaScript script; nested tool calls are permission-checked separately\./,
    fill: () => t("Tool code_mode will run a JavaScript script; nested tool calls are permission-checked separately."),
  },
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
    re: / SANDBOX ESCALATION: this command will retry with network access widened for this one command \(raw network\/ICMP(?: to ([^,]+))?, bypassing the sandbox proxy\); filesystem writes stay confined to the sandbox\./g,
    fill: (m) =>
      m[1]
        ? t(
            " SANDBOX ESCALATION: this command will retry with network access widened for this one command (raw network/ICMP to $TARGET, bypassing the sandbox proxy); filesystem writes stay confined to the sandbox.",
          ).replaceAll("$TARGET", m[1])
        : t(
            " SANDBOX ESCALATION: this command will retry with network access widened for this one command (raw network/ICMP, bypassing the sandbox proxy); filesystem writes stay confined to the sandbox.",
          ),
  },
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

function localizeEscalationCapability(capability: string): string {
  const rawTarget = /^network access widened \(raw network\/ICMP to (.+)\)$/.exec(capability);
  if (rawTarget) {
    return t("network access widened (raw network/ICMP to $TARGET)").replaceAll("$TARGET", rawTarget[1]!);
  }
  if (capability === "network access widened (raw network/ICMP)") return t("network access widened (raw network/ICMP)");
  if (capability === "network access widened") return t("network access widened");
  if (capability === "host reads reopened while writes stay jailed") return t("host reads reopened while writes stay jailed");
  const native = /^native host execution of (.+)$/.exec(capability);
  if (native) return t("native host execution of $TARGET").replaceAll("$TARGET", native[1]!);
  if (capability === "the jail dropped") return t("the jail dropped");
  return capability;
}

const ESCALATION_JUSTIFICATION_RE =
  /OS sandbox blocked this command \((network|read|write|other) denial\); retrying with (network access widened(?: \(raw network\/ICMP(?: to .+?)?\))?|host reads reopened while writes stay jailed|native host execution of .+?|the jail dropped) for this one command\./g;

export function localizePermissionReason(reason: string): string {
  if (!reason) return reason;
  let out = reason;
  let pluginPrefix = "";
  out = out.replace(/^\[plugin "(.+?)"\] /, (_, name: string) => {
    pluginPrefix = t('[plugin "$NAME"] ').replaceAll("$NAME", name);
    return "";
  });
  for (const { re, fill } of TEMPLATES) {
    const m = out.match(re);
    if (!m) continue;
    out = out.replace(re, fill(m));
    break;
  }
  for (const { re, fill } of SCOPED_ESCALATION_PATTERNS) {
    out = out.replace(re, (...args) => fill(args as unknown as RegExpMatchArray));
  }
  out = out.replace(ESCALATION_JUSTIFICATION_RE, (full, kind: string, capability: string) => {
    if (!kind || !capability) return full;
    return t("OS sandbox blocked this command ($KIND); retrying with $CAPABILITY for this one command.")
      .replaceAll("$KIND", t(`${kind} denial`))
      .replaceAll("$CAPABILITY", localizeEscalationCapability(capability));
  });
  out = out.replace(/ Matched ask rule "([^"]+)"\./g, (_, rule: string) => t(' Matched ask rule "$RULE".').replaceAll("$RULE", rule));
  out = out.replace(new RegExp(GIT_CONFIG_REASON.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"), () => t(GIT_CONFIG_REASON));
  out = out.replace(/ NETWORK UPLOAD: ([^;]+); it may send local data off this machine\./g, (_, why: string) =>
    t(" NETWORK UPLOAD: $WHY; it may send local data off this machine.").replaceAll("$WHY", localizeUploadWhy(why)),
  );
  out = out.replace(/ Detected script effects: ([\s\S]+)\.$/, (_, summary: string) => {
    if (summary === CODE_MODE_OPAQUE_SUMMARY) {
      return t(" Detected script effects: dynamic or obfuscated calls; always-allow is unavailable for this script.");
    }
    return t(" Detected script effects: $EFFECTS.").replaceAll("$EFFECTS", localizeCodeModeEffects(summary));
  });
  for (const en of FRAGMENTS) {
    if (out.includes(en)) out = out.split(en).join(t(en));
  }
  return pluginPrefix + out;
}

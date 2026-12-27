// Screen-reader linear mode: append-only plain text, no alternate screen,
// no cursor addressing. Each event is one line a reader can consume in order.

import { createInterface } from "node:readline";
import type { QuestionRequest } from "@codepilot/core";
import {
  localizePermissionReason,
  permissionPluginSourceCopy,
  permissionTriggerLine,
  questionSourceCopy,
  sandboxEscalationAlwaysAllowCopy,
} from "@codepilot/ui-kit";
import { t } from "./i18n.js";
import type { PendingPermission, PermissionBridge, QuestionBridge } from "./ui/controller.js";

interface LinearSession {
  subscribe(listener: (e: { type: string; [key: string]: unknown }) => void): () => void;
  turns: { prompt(text: string): Promise<unknown> };
}

export type { LinearSession };

export function eventLine(e: { type: string; [key: string]: unknown }): string | undefined {
  if (e.type === "message" && (e.role === "assistant" || e.role === "user")) {
    const content = Array.isArray(e.content) ? e.content : [];
    const text = content
      .filter((b): b is { type: "text"; text: string } => Boolean(b && typeof b === "object" && (b as { type?: string }).type === "text"))
      .map((b) => b.text)
      .join("");
    return text ? `${String(e.role)}: ${text}` : undefined;
  }
  if (e.type === "tool_call") return `tool: ${String(e.name ?? "")}`;
  if (e.type === "tool_result") return `tool result: ${String(e.content ?? "").slice(0, 200)}`;
  if (e.type === "status") return `status: ${String(e.status ?? "")}`;
  if (e.type === "error") return `error: ${String(e.message ?? "")}`;
  if (e.type === "system_notice") return `notice: ${String(e.text ?? "")}`;
  return undefined;
}

export async function runLinearApp(opts: {
  session: LinearSession;
  permissionBridge: PermissionBridge;
  questionBridge: QuestionBridge;
  initialPrompt?: string;
  /** Injectable streams for deterministic tests; production uses the process stdio. */
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}): Promise<void> {
  const out = opts.output ?? process.stdout;
  const line = (text: string): void => {
    out.write(`${text}\n`);
  };
  line(t("Screen reader mode"));
  opts.session.subscribe((e) => {
    const rendered = eventLine(e);
    if (rendered) line(rendered);
  });

  let pendingPermission: PendingPermission | undefined;
  let pendingQuestion: QuestionRequest | undefined;
  let awaitingFeedback = false;
  opts.permissionBridge.onPending((req) => {
    pendingPermission = req;
    awaitingFeedback = false;
    const reason = localizePermissionReason(req.reason);
    const plugin = req.pluginName ? ` ${permissionPluginSourceCopy(req.pluginName)}` : "";
    line(`${t("Approval needed")}: ${req.toolName} — ${reason}.${plugin}`);
    if (req.provenance) {
      const trigger = permissionTriggerLine(req.provenance);
      if (trigger) line(`${t("triggered by:")} ${trigger}`);
    }
    if (req.alwaysProposal && req.alwaysProposal.rules.length > 0) {
      const exact = req.alwaysProposal.exact ? ` ${t("(exact line only)")}` : "";
      line(`${t("always grants:")} ${req.alwaysProposal.rules.join("  ·  ")}${exact}`);
    }
    const always = req.alwaysProposal && req.alwaysProposal.rules.length > 0;
    const alwaysLabel = req.sandboxEscalation ? sandboxEscalationAlwaysAllowCopy(req.sandboxEscalationScope) : t("Always this session");
    const choices = [`1 ${t("Allow")}`, `2 ${t("Deny")}`, `3 ${t("Deny with feedback")}`, ...(always ? [`4 ${alwaysLabel}`] : [])];
    line(choices.join("  "));
  });
  opts.questionBridge.onPending((req) => {
    pendingQuestion = req;
    const source = questionSourceCopy(req.source);
    line(`${source}: ${req.questions?.[0]?.question ?? req.requestId}`);
  });

  const rl = createInterface({
    input: opts.input ?? process.stdin,
    output: out as NodeJS.WritableStream,
    terminal: false,
  });
  const ask = (prompt: string) =>
    new Promise<string>((resolve) => {
      rl.question(`${prompt}> `, resolve);
    });

  if (opts.initialPrompt) {
    line(`user: ${opts.initialPrompt}`);
    await opts.session.turns.prompt(opts.initialPrompt);
  }

  for (;;) {
    const input = (await ask(t("Prompt"))).trim();
    if (!input) continue;
    if (input === "/exit" || input === "/quit") break;
    if (pendingPermission) {
      if (awaitingFeedback) {
        opts.permissionBridge.resolve(pendingPermission.requestId, { decision: "deny", feedback: input });
        pendingPermission = undefined;
        awaitingFeedback = false;
        continue;
      }
      if (input === "3") {
        awaitingFeedback = true;
        line(t("Deny and tell the model what to do instead:"));
        continue;
      }
      const allow = input === "1" || input.toLowerCase() === "y" || input.toLowerCase() === "allow";
      const always = input === "4" || input.toLowerCase() === "always";
      opts.permissionBridge.resolve(pendingPermission.requestId, always ? "always" : allow ? "allow" : "deny");
      pendingPermission = undefined;
      continue;
    }
    if (pendingQuestion) {
      const q = pendingQuestion.questions?.[0];
      opts.questionBridge.resolve(pendingQuestion.requestId, q ? { [q.id]: input } : {});
      pendingQuestion = undefined;
      continue;
    }
    await opts.session.turns.prompt(input);
  }
  rl.close();
}

export function screenReaderRequested(flag: boolean): boolean {
  if (flag) return true;
  const env = process.env.CODEPILOT_SCREEN_READER;
  return env === "1" || env === "true";
}

/**
 * Permission rules visibility: what the agent may do without asking, and why.
 * Three scopes — session (in-memory Always grants, die with the session),
 * repo (persisted in the project), user (persisted globally) — plus the
 * escalation-scoped grants (exact unsandboxed command patterns approved this
 * session, never persisted). Repo/user rules can be removed here; session
 * rules are read-only because they expire with the session anyway.
 */
import { useCallback, useEffect, useState } from "react";
import { t } from "../../i18n.js";
import { describeError } from "../../protocol/client.js";
import type { Codepilot } from "../../state/useCodepilot.js";

type Scope = "session" | "repo" | "user";
type Rules = { allow: string[]; ask: string[]; deny: string[]; escalation?: string[] };

const EFFECT_LABEL: Record<string, string> = { allow: "allow", ask: "ask", deny: "deny" };
const EFFECT_CLASS: Record<string, string> = {
  allow: "text-[var(--color-ok)]",
  ask: "text-[var(--color-accent)]",
  deny: "text-[var(--color-remove)]",
};

function RuleRow({
  rule,
  effect,
  onRemove,
}: {
  rule: string;
  effect: string;
  onRemove?: (() => void) | undefined;
}): React.ReactElement {
  return (
    <div className="flex items-center gap-2 rounded-lg border border-[var(--color-edge-subtle)] px-2.5 py-1.5">
      <span className={`shrink-0 text-[11px] font-medium ${EFFECT_CLASS[effect] ?? ""}`}>{t(EFFECT_LABEL[effect] ?? effect)}</span>
      <code className="min-w-0 flex-1 truncate text-[12px] text-[var(--color-ink)]" title={rule}>{rule}</code>
      {onRemove && (
        <button
          type="button"
          className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-[var(--color-remove)] hover:bg-[var(--color-remove)]/10"
          onClick={onRemove}
        >
          {t("Delete")}
        </button>
      )}
    </div>
  );
}

function ScopeBlock({
  title,
  hint,
  rules,
  onRemove,
}: {
  title: string;
  hint: string;
  rules: Rules | null;
  onRemove?: ((rule: string, effect: "allow" | "ask" | "deny") => void) | undefined;
}): React.ReactElement {
  const empty =
    rules !== null &&
    rules.allow.length === 0 &&
    rules.ask.length === 0 &&
    rules.deny.length === 0 &&
    (rules.escalation?.length ?? 0) === 0;
  return (
    <div className="mb-4">
      <div className="mb-1 text-[12.5px] font-semibold text-[var(--color-ink)]">{title}</div>
      <div className="mb-2 text-[11.5px] text-[var(--color-ink-faint)]">{hint}</div>
      {rules === null && <div className="text-[12px] text-[var(--color-ink-dim)]">{t("Loading…")}</div>}
      {empty && <div className="text-[12px] text-[var(--color-ink-dim)]">{t("No rules in this scope.")}</div>}
      {rules !== null && (
        <div className="flex flex-col gap-1.5">
          {(["allow", "ask", "deny"] as const).flatMap((effect) =>
            rules[effect].map((rule) => (
              <RuleRow
                key={`${effect}:${rule}`}
                rule={rule}
                effect={effect}
                {...(onRemove ? { onRemove: () => onRemove(rule, effect) } : {})}
              />
            )),
          )}
          {(rules.escalation ?? []).map((rule) => (
            <div key={`esc:${rule}`} className="flex items-center gap-2 rounded-lg border border-[var(--color-warn)]/30 bg-[var(--color-warn)]/5 px-2.5 py-1.5">
              <span className="shrink-0 text-[11px] font-medium text-[var(--color-warn)]">{t("unsandboxed")}</span>
              <code className="min-w-0 flex-1 truncate text-[12px] text-[var(--color-ink)]" title={rule}>{rule}</code>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function PermissionsSection({ cp }: { cp: Codepilot }): React.ReactElement {
  const sessionId = cp.state.sessionId;
  const [rules, setRules] = useState<Record<Scope, Rules | null>>({ session: null, repo: null, user: null });
  const [error, setError] = useState("");

  const load = useCallback(async (): Promise<void> => {
    if (!sessionId) return;
    try {
      const [session, repo, user] = await Promise.all([
        cp.client.listPermissions(sessionId, "session"),
        cp.client.listPermissions(sessionId, "repo"),
        cp.client.listPermissions(sessionId, "user"),
      ]);
      setRules({ session, repo, user });
      setError("");
    } catch (err) {
      setError(describeError(err));
    }
  }, [cp.client, sessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = useCallback(
    (scope: "repo" | "user") =>
      async (rule: string, effect: "allow" | "ask" | "deny"): Promise<void> => {
        if (!sessionId) return;
        try {
          await cp.client.removePermission(sessionId, rule, effect, scope);
          await load();
        } catch (err) {
          setError(describeError(err));
        }
      },
    [cp.client, sessionId, load],
  );

  if (!sessionId) {
    return <div className="p-2 text-[12.5px] text-[var(--color-ink-dim)]">{t("Open a session to inspect its permission rules.")}</div>;
  }

  return (
    <div className="p-1">
      <div className="mb-3 text-[12px] text-[var(--color-ink-dim)]">
        {t("Rules decide what runs without asking. Session grants die with this session; repo and user rules persist.")}
      </div>
      {error && (
        <div className="mb-3 rounded-lg border border-[var(--color-remove)]/30 bg-[var(--color-remove)]/10 px-3 py-2 text-[12px] text-[var(--color-remove)]">
          {error}
        </div>
      )}
      <ScopeBlock
        title={t("This session")}
        hint={t("Always-grants made in this session. Never persisted; unsandboxed entries run outside the OS jail when reused.")}
        rules={rules.session}
      />
      <ScopeBlock
        title={t("This repository")}
        hint={t("Persisted in the project config; apply to every session in this repo.")}
        rules={rules.repo}
        onRemove={remove("repo")}
      />
      <ScopeBlock
        title={t("User (all projects)")}
        hint={t("Persisted in your global config; apply everywhere.")}
        rules={rules.user}
        onRemove={remove("user")}
      />
    </div>
  );
}

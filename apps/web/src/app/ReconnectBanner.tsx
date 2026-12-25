import { SpinnerIcon } from "../components/Icons.js";
import type { Codepilot } from "../state/useCodepilot.js";
import { t } from "../i18n.js";

export function ReconnectBanner({ cp }: { cp: Codepilot }): React.ReactElement | null {
  const s = cp.state;
  if (s.connection === "connected" || s.reconnectAttempt === undefined) return null;
  return (
    <div className="mb-2 flex items-center gap-2 px-1 py-1 text-[12px] text-[var(--color-ink-faint)]">
      <SpinnerIcon className="h-3.5 w-3.5" />
      {t("reconnecting")}
      {s.connectionError && s.connectionError !== "transport ended" && s.connectionError !== "socket closed" && (
        <span className="truncate opacity-75">{s.connectionError}</span>
      )}
    </div>
  );
}

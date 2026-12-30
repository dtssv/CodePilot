import { useEffect, useState } from "react";
import { SpinnerIcon } from "../components/Icons.js";
import type { Codepilot } from "../state/useCodepilot.js";
import { t } from "../i18n.js";

/** Keep a fast automatic reconnect from flashing the banner during heavy
 * history replay; only a reconnect that lasts past this grace period shows. */
const RECONNECT_BANNER_DELAY_MS = 1200;

export function ReconnectBanner({ cp }: { cp: Codepilot }): React.ReactElement | null {
  const s = cp.state;
  const reconnecting = s.connection !== "connected" && s.reconnectAttempt !== undefined;
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!reconnecting) {
      setVisible(false);
      return;
    }
    if (visible) return;
    const timer = setTimeout(() => setVisible(true), RECONNECT_BANNER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [reconnecting, visible]);
  if (!reconnecting || !visible) return null;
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

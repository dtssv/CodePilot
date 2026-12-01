/**
 * Last-resort UI guard.
 *
 * React unmounts the whole tree when a render throws, which on the Desktop
 * surface is an unrecoverable black window. One bad panel (a config field that
 * arrived undefined, say) should not take the app with it, so panels are
 * wrapped in this boundary: the failure is contained and the user gets a
 * retry instead of a blank screen.
 */
import { Component, type ErrorInfo, type ReactNode } from "react";

import { t } from "../i18n.js";

type Props = {
  /** Short label shown in the fallback, e.g. the panel name. */
  label?: string;
  children: ReactNode;
};

type State = {
  error: Error | null;
};

export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    // Keep the stack visible in devtools; the packaged app has no console UI.
    console.error("[codepilot] panel crashed", error, info.componentStack);
  }

  private reset = (): void => {
    this.setState({ error: null });
  };

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="space-y-3 p-4">
        <div className="text-[13px] font-semibold text-[var(--color-ink)]">
          {this.props.label ? `${this.props.label} — ` : ""}
          {t("Something went wrong")}
        </div>
        <pre className="max-h-40 overflow-auto rounded-lg border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken,transparent)] p-2 text-[11px] whitespace-pre-wrap text-[var(--color-remove)]">
          {error.message}
        </pre>
        <button type="button" className="cp-btn-ghost" onClick={this.reset}>
          {t("Try again")}
        </button>
      </div>
    );
  }
}

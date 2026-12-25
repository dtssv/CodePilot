function GeneralRow({
  title,
  hint,
  detail,
  children,
}: {
  title: string;
  /** Optional status line (e.g. current engine version). */
  hint?: string;
  /** Short explanation under the title, matching the settings-row pattern. */
  detail?: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="flex items-center gap-4 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-[var(--color-ink)]">{title}</div>
        {(detail || hint) && (
          <div className="mt-0.5 text-[12px] leading-4 text-[var(--color-ink-faint)]">{detail ?? hint}</div>
        )}
        {detail && hint && (
          <div className="mt-0.5 text-[12px] leading-4 text-[var(--color-ink-faint)]">{hint}</div>
        )}
      </div>
      {children}
    </div>
  );
}

export { GeneralRow };
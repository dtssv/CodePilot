import { PlusIcon } from "../Icons.js";

export function NewButton({
  label,
  onClick,
  disabled,
  title,
}: {
  label: string;
  onClick(): void;
  disabled?: boolean;
  title?: string;
}): React.ReactElement {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className="flex w-full items-center gap-2 rounded-sm border border-[var(--color-edge)] bg-[var(--color-surface-raised)] px-3 py-2 text-[13px] font-medium text-[var(--color-ink)] shadow-sm transition-colors hover:border-[var(--color-ink-faint)] hover:bg-[var(--color-surface-hover)] disabled:cursor-not-allowed disabled:opacity-40"
    >
      <PlusIcon className="h-4 w-4 shrink-0 text-[var(--color-ink-faint)]" />
      {label}
    </button>
  );
}
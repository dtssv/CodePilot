/** iOS-style binary switch for settings — the standard control shape in
 * settings pages. A plain checkbox reads as a form element in an admin panel;
 * the pill switch reads as a preference. Uses the accent only in the on state;
 * the off state is a neutral track so a settings page full of switches stays
 * quiet. */
export function Toggle({
  checked,
  onChange,
  disabled,
  title,
}: {
  checked: boolean;
  onChange(next: boolean): void;
  disabled?: boolean;
  title?: string;
}): React.ReactElement {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      title={title}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-40 ${
        checked ? "bg-[var(--color-accent-strong)]" : "bg-[var(--color-edge)]"
      }`}
    >
      <span
        className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-sm transition-transform duration-150 ${
          checked ? "translate-x-[18px]" : "translate-x-[2px]"
        }`}
      />
    </button>
  );
}

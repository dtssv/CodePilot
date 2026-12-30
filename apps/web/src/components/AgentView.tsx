import type { ComposerProps } from "./Chrome.js";
import { Composer } from "./Chrome.js";
import { ArrowRightIcon, BookIcon, ChartIcon, FolderIcon, GlobeIcon, PencilIcon, WrenchIcon } from "./Icons.js";
import { t } from "../i18n.js";

const TEMPLATES: Array<{ title: string; prompt: string; icon: React.ReactNode }> = [
  {
    title: "Organize a folder",
    prompt: "Sort the files in this folder into sensible subfolders and give me a summary of what moved.",
    icon: <FolderIcon className="h-4 w-4" />,
  },
  {
    title: "Write a weekly report",
    prompt: "Read the git log of the last 7 days and write a concise weekly report grouped by theme.",
    icon: <PencilIcon className="h-4 w-4" />,
  },
  {
    title: "Analyze data",
    prompt: "Find the CSV/Excel files here, analyze them and summarize the key findings with numbers.",
    icon: <ChartIcon className="h-4 w-4" />,
  },
  {
    title: "Fix failing tests",
    prompt: "Run the test suite, find the failing tests and fix them. Explain each fix.",
    icon: <WrenchIcon className="h-4 w-4" />,
  },
  {
    title: "Write documentation",
    prompt: "Write a README for this project: what it does, how to run it, and the main modules.",
    icon: <BookIcon className="h-4 w-4" />,
  },
  {
    title: "Research a topic",
    prompt: "Research the topic I describe next on the web and write a sourced summary.",
    icon: <GlobeIcon className="h-4 w-4" />,
  },
];

/** Landing screen of the agent app: one big prompt and task templates. */
export function AgentHome({
  composer,
  cwd,
  onPickTemplate,
}: {
  composer: ComposerProps;
  cwd: string;
  onPickTemplate(prompt: string): void;
}): React.ReactElement {
  return (
    <div className="relative flex min-h-full flex-col items-center justify-center px-6 py-10">
      <div className="relative w-full max-w-2xl">
        <div className="mb-7 flex flex-col items-center text-center">
          <h1 className="text-[28px] font-semibold tracking-tight text-[var(--color-ink)]">{t("What should we get done today?")}</h1>
        </div>
        <Composer {...composer} size="lg" autoFocus />
        {cwd && (
          <div className="mt-2 flex items-center justify-center gap-1.5 text-[12px] text-[var(--color-ink-faint)]">
            <FolderIcon className="h-3 w-3" />
            <span className="truncate font-mono">{cwd}</span>
          </div>
        )}
        <div className="mt-7 grid gap-2.5 sm:grid-cols-2">
          {TEMPLATES.map((tpl) => (
            <button
              key={tpl.title}
              type="button"
              onClick={() => onPickTemplate(t(tpl.prompt))}
              className="group flex items-center gap-3 rounded-[12px] border border-[var(--color-edge-subtle)] bg-[var(--color-surface)] px-3.5 py-3 text-left transition-all duration-150 hover:border-[var(--color-edge)] hover:bg-[var(--color-surface-raised)] hover:shadow-[0_2px_10px_rgb(0_0_0/0.06)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ink)]/20"
            >
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-[var(--color-surface-sunken)] text-[var(--color-ink-dim)] transition-colors group-hover:bg-[var(--color-bg)] group-hover:text-[var(--color-ink)]">
                {tpl.icon}
              </span>
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--color-ink-dim)] transition-colors group-hover:text-[var(--color-ink)]">
                {t(tpl.title)}
              </span>
              <ArrowRightIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink-faint)] opacity-0 transition-all duration-150 group-hover:translate-x-0.5 group-hover:opacity-100" />
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

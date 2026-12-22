/** Static section registry + join for the cached system prefix. */

import { estimateTokens } from "@codepilot/context/tokens.js";

export interface StaticSection {
  name: string;
  order: number;
  source?: "core" | "model" | "plugin";
  /**
   * Tools this section requires. Renders only when every listed tool is
   * exposed this session. Omit for always-on sections.
   */
  requires?: string[];
  text: string;
}

/** Per-section token attribution for the static prefix. */
export interface SectionTokenReport {
  name: string;
  text: string;
  tokens: number;
}

interface AssembledSections {
  text: string;
  sections: SectionTokenReport[];
  totalTokens: number;
}

/** Assemble sections: dedup by name (model overrides core), sort, join. */
export function assembleSections(sections: StaticSection[], have?: Set<string>): string {
  return assembleSectionsDetailed(sections, have).text;
}

/** Same as {@link assembleSections}, plus per-section token counts. */
export function assembleSectionsDetailed(
  sections: StaticSection[],
  have?: Set<string>,
): AssembledSections {
  const byName = new Map<string, StaticSection>();
  for (const s of sections) {
    const existing = byName.get(s.name);
    if (existing) {
      // Last-wins override: a duplicate name replaces the
      // earlier section with a warning instead of crashing prompt assembly on
      // the hot path. Plugins reusing a core name degrade to an override
      // rather than killing the session's system prompt outright.
      console.warn(
        `[systemPrompt] duplicate section "${s.name}" — overriding ` +
          `(source: ${existing.source ?? "core"} -> ${s.source ?? "core"})`,
      );
    }
    byName.set(s.name, s);
  }
  const ordered = [...byName.values()]
    .filter((s) => !s.requires || !have || s.requires.every((t) => have.has(t)))
    .sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const reports: SectionTokenReport[] = ordered.map((s) => ({
    name: s.name,
    text: s.text,
    tokens: estimateTokens(s.text),
  }));
  // Trailing newline matches the historical assembleSections contract.
  const text = reports.map((s) => s.text).join("\n\n") + "\n";
  const totalTokens = reports.reduce((n, s) => n + s.tokens, 0);
  return { text, sections: reports, totalTokens };
}

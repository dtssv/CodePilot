/** First-class capability surfaces and their lazy-loading navigation payload.
 *
 * Kept dependency-free so menu/palette/layout code can dispatch feature opens
 * without statically importing the dialog and its settings sections. */

export type HubTab = "skills" | "connectors" | "custom-mcp";

export type FeatureSection = HubTab | "remote" | "schedule" | "memory" | "invocations" | "subagents" | "permissions";

export const FEATURE_SECTIONS: readonly FeatureSection[] = [
  "connectors",
  "custom-mcp",
  "skills",
  "remote",
  "schedule",
  "memory",
  "invocations",
  "subagents",
  "permissions",
] as const;

export const HUB_TABS: readonly HubTab[] = ["skills", "connectors", "custom-mcp"];

export function isFeatureSection(section: string | undefined): section is FeatureSection {
  return !!section && (FEATURE_SECTIONS as readonly string[]).includes(section);
}

export function isHubTab(section: string | undefined): section is HubTab {
  return !!section && (HUB_TABS as readonly string[]).includes(section);
}

export interface PendingFeatureOpen {
  section: string;
  args?: string;
}

let pendingFeature: PendingFeatureOpen | undefined;

export function openFeature(section: FeatureSection, args?: string): void {
  pendingFeature = args !== undefined ? { section, args } : { section };
  window.dispatchEvent(
    new CustomEvent("codepilot:open-feature", {
      detail: args !== undefined ? { section, args } : { section },
    }),
  );
}

export function consumePendingFeature(): PendingFeatureOpen | undefined {
  const pending = pendingFeature;
  pendingFeature = undefined;
  return pending;
}

export function hasPendingFeature(): boolean {
  return pendingFeature !== undefined;
}

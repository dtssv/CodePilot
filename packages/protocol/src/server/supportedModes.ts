// The agent modes the wire protocol exposes. Kept in a leaf module so
// handlers can validate against the list without importing the composition
// root (server.ts) — handlers importing their composer is a layering inversion.
import type { AgentMode } from "@codepilot/core";

export const SUPPORTED_MODES: AgentMode[] = ["chat", "plan", "agent"];

// Redaction call-sites in the loop. The policy implementation is injected by
// the composition root; this module only centralises the required-port check
// and the extra-pattern forwarding contract.

import type { AgentDeps } from "@codepilot/agentkernel/types.js";

export function redactForTranscript(deps: AgentDeps, text: string): string {
  if (typeof deps.redactText !== "function") {
    throw new Error(
      "AgentDeps.redactText is required: the composition root must inject the trust redaction implementation",
    );
  }
  return deps.redactText(text, deps.redactPatterns);
}

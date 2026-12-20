// Per-turn tool-result budget. Individual tools already spill large bodies;
// this caps the *sum* of inline results in one assistant turn so a fan of
// greps/reads cannot blow the next provider request. Budgets are measured in
// the unit the model capability declares (tokens by default, chars as a
// legacy/explicit fallback), and the omission strategy decides whether a
// shrunk result keeps both ends (middle) or only the head (tail). Every
// shrunk or elided result keeps its artifact retrieval path, or says plainly
// that the full body is unavailable.

import { estimateTokens } from "@codepilot/context/tokens.js";
import type { ModelCapabilities } from "@codepilot/contracts/modelCapabilities.js";
import { snapHeadLineEnd, snapTailLineStart } from "@codepilot/toolkernel/spill.js";

/** Soft ceiling on total tool_result chars returned in one turn (legacy
 * numeric-call default; the resolved default policy is token-based). */
export const MAX_TOOL_RESULT_CHARS_PER_MESSAGE = 200_000;

/** Conservative per-turn inline budget applied when the model declares no
 * truncation policy of its own. */
export const DEFAULT_TOOL_RESULT_TOKEN_BUDGET_PER_MESSAGE = 50_000;

const INLINE_HEAD = 4_000;
const INLINE_TAIL = 1_000;

interface BudgetedToolResult {
  content: string;
  artifactRef?: string;
  name: string;
}

/** Aggregate inline budget plus the omission strategy for one turn. */
export interface ToolResultBudgetPolicy {
  unit: "tokens" | "chars";
  budget: number;
  omission: "middle" | "tail";
}

/** Enforcement-time policy: the model-facing fields plus an injectable
 * estimator so tests can pin exact token arithmetic. */
export interface ToolResultBudgetEnforcement extends ToolResultBudgetPolicy {
  estimate?: (text: string) => number;
}

export type ResolvedToolResultBudgetPolicy = ToolResultBudgetPolicy & {
  source: "model-capability" | "default";
};

/** Resolve the per-turn tool-result budget for a model. A declared
 * `truncationPolicy.toolResults` wins; unknown models get the conservative
 * token default. */
export function resolveToolResultBudgetPolicy(
  capabilities?: Pick<ModelCapabilities, "truncationPolicy">,
): ResolvedToolResultBudgetPolicy {
  const configured = capabilities?.truncationPolicy?.toolResults;
  if (configured && Number.isFinite(configured.budget) && configured.budget > 0) {
    return {
      unit: configured.unit,
      budget: Math.floor(configured.budget),
      omission: configured.omission ?? "middle",
      source: "model-capability",
    };
  }
  return {
    unit: "tokens",
    budget: DEFAULT_TOOL_RESULT_TOKEN_BUDGET_PER_MESSAGE,
    omission: "middle",
    source: "default",
  };
}

function normalizePolicy(
  budgetOrPolicy: number | ToolResultBudgetEnforcement | undefined,
): Required<ToolResultBudgetEnforcement> {
  if (typeof budgetOrPolicy === "number") {
    return {
      unit: "chars",
      budget: budgetOrPolicy,
      omission: "middle",
      estimate: estimateTokens,
    };
  }
  const resolved: ToolResultBudgetEnforcement =
    budgetOrPolicy ?? resolveToolResultBudgetPolicy(undefined);
  return {
    unit: resolved.unit,
    budget: resolved.budget,
    omission: resolved.omission,
    estimate: resolved.estimate ?? estimateTokens,
  };
}

/**
 * While the sum of inline `content` exceeds the budget, shrink the largest
 * result — head+tail for `middle`, head-only for `tail` — writing an artifact
 * when missing so the retrieval path survives. Results too small to shrink
 * further collapse to a one-line pointer (or an explicit unavailable notice
 * when no artifact could be written). Numeric `budgetOrPolicy` is a legacy
 * char budget; the object form carries unit/omission/estimator.
 */
export async function enforceToolResultBudget(
  items: BudgetedToolResult[],
  writeArtifact: (text: string, hint: string) => Promise<string>,
  budgetOrPolicy?: number | ToolResultBudgetEnforcement,
): Promise<BudgetedToolResult[]> {
  const policy = normalizePolicy(budgetOrPolicy);
  const out = items.map((i) => ({ ...i }));
  const elided = new Set<number>();
  const cost = (text: string): number =>
    policy.unit === "chars" ? text.length : policy.estimate(text);
  const total = (): number => out.reduce((s, i) => s + cost(i.content), 0);
  const unitLabel = policy.unit === "chars" ? "chars" : "tokens";
  const budgetLabel = `${policy.budget.toLocaleString()} ${unitLabel}`;

  const artifactFor = async (item: BudgetedToolResult): Promise<string | undefined> => {
    if (item.artifactRef) return item.artifactRef;
    try {
      const ref = await writeArtifact(item.content, `tool_result_budget:${item.name}`);
      item.artifactRef = ref;
      return ref;
    } catch {
      return undefined;
    }
  };

  // The loop strictly reduces the char length of one result per iteration
  // (halving, then a one-line elision floor), so it terminates even when the
  // token estimator is not char-monotonic; the iteration cap is pure defense.
  for (let guard = 0; guard < 10_000 && total() > policy.budget; guard++) {
    let best = -1;
    let bestCost = 0;
    for (let i = 0; i < out.length; i++) {
      if (elided.has(i)) continue;
      const c = cost(out[i]!.content);
      if (c > bestCost) {
        best = i;
        bestCost = c;
      }
    }
    if (best < 0) break;
    const item = out[best]!;
    const ref = await artifactFor(item);
    const pointer = ref
      ? `full output in artifact ${ref} — use read_artifact`
      : "full result unavailable: artifact write failed";

    // Halve the inline allowance each round (capped by the standard stub
    // size on the first pass); reserve room for the marker itself.
    const firstCap = INLINE_HEAD + INLINE_TAIL;
    const allowance = Math.max(0, Math.min(firstCap, Math.floor(item.content.length / 2)));
    const omittedEstimate = Math.max(0, item.content.length - allowance);
    const markerText =
      `[... ~${omittedEstimate.toLocaleString()} chars omitted; ` +
      `turn tool-result budget ${budgetLabel}; ${pointer} ...]`;
    const roomForBody = allowance - markerText.length - 8;

    if (roomForBody < 200) {
      // Nothing meaningful fits beside the marker: collapse to the pointer.
      item.content = `[inline result elided by turn tool-result budget ${budgetLabel}; ${pointer}]`;
      elided.add(best);
      continue;
    }

    const headAllowance = policy.omission === "tail"
      ? roomForBody
      : Math.floor((roomForBody * 4) / 5);
    const tailAllowance = policy.omission === "tail" ? 0 : roomForBody - headAllowance;
    const headEnd = snapHeadLineEnd(item.content, headAllowance);
    const tailStart = tailAllowance > 0 ? snapTailLineStart(item.content, tailAllowance) : item.content.length;
    if (tailStart > headEnd && tailAllowance > 0) {
      item.content =
        item.content.slice(0, headEnd) +
        `\n\n${markerText}\n\n` +
        item.content.slice(tailStart);
    } else {
      item.content = item.content.slice(0, headEnd) + `\n\n${markerText}`;
    }
  }
  return out;
}

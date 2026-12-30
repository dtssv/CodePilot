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
import { snapHeadLineEnd, snapTailLineStart } from "@codepilot/kernel/spill.js";

/** Soft ceiling on total tool_result chars returned in one turn (legacy
 * numeric-call default; the resolved default policy is token-based). */
export const MAX_TOOL_RESULT_CHARS_PER_MESSAGE = 200_000;

/** Conservative per-turn inline budget applied when the model declares no
 * truncation policy of its own. Parallel reads/greps larger than this spill
 * their tails to artifacts, keeping the next request's uncached growth small. */
export const DEFAULT_TOOL_RESULT_TOKEN_BUDGET_PER_MESSAGE = 24_000;

/** Default per-result ceiling (tokens) applied before the aggregate pass so a
 * single read/shell dump cannot dominate a request even when the turn budget
 * has room. Matches the conservative 10k-token unified-exec ceiling. */
export const DEFAULT_TOOL_RESULT_MAX_RESULT_TOKENS = 10_000;

/** Byte-mode fallback for the per-result ceiling (matches read tool caps). */
export const DEFAULT_TOOL_RESULT_MAX_RESULT_CHARS = 40_000;

const INLINE_HEAD = 4_000;
const INLINE_TAIL = 1_000;

interface BudgetedToolResult {
  content: string;
  artifactRef?: string | undefined;
  name: string;
}

/** Aggregate inline budget plus the omission strategy for one turn. */
export interface ToolResultBudgetPolicy {
  unit: "tokens" | "chars";
  budget: number;
  /** Per-result ceiling in the same unit as `budget`. */
  maxResult?: number | undefined;
  omission: "middle" | "tail";
}

/** Enforcement-time policy: the model-facing fields plus an injectable
 * estimator so tests can pin exact token arithmetic. */
export interface ToolResultBudgetEnforcement extends ToolResultBudgetPolicy {
  estimate?: ((text: string) => number) | undefined;
}

export type ResolvedToolResultBudgetPolicy = ToolResultBudgetPolicy & {
  maxResult: number;
  source: "model-capability" | "default";
};

/** Resolve the per-turn tool-result budget for a model. A declared
 * `truncationPolicy.toolResults` wins; unknown models get the conservative
 * token default. */
export function resolveToolResultBudgetPolicy(capabilities?: Pick<ModelCapabilities, "truncationPolicy">): ResolvedToolResultBudgetPolicy {
  const configured = capabilities?.truncationPolicy?.toolResults;
  if (configured && Number.isFinite(configured.budget) && configured.budget > 0) {
    const unit = configured.unit;
    const maxResult =
      typeof configured.maxResult === "number" && Number.isFinite(configured.maxResult) && configured.maxResult > 0
        ? Math.floor(configured.maxResult)
        : unit === "chars"
          ? DEFAULT_TOOL_RESULT_MAX_RESULT_CHARS
          : DEFAULT_TOOL_RESULT_MAX_RESULT_TOKENS;
    return {
      unit,
      budget: Math.floor(configured.budget),
      maxResult,
      omission: configured.omission ?? "middle",
      source: "model-capability",
    };
  }
  return {
    unit: "tokens",
    budget: DEFAULT_TOOL_RESULT_TOKEN_BUDGET_PER_MESSAGE,
    maxResult: DEFAULT_TOOL_RESULT_MAX_RESULT_TOKENS,
    omission: "middle",
    source: "default",
  };
}

function normalizePolicy(
  budgetOrPolicy: number | ToolResultBudgetEnforcement | undefined,
): ToolResultBudgetPolicy & { maxResult: number; estimate: (text: string) => number } {
  if (typeof budgetOrPolicy === "number") {
    return {
      unit: "chars",
      budget: budgetOrPolicy,
      maxResult: DEFAULT_TOOL_RESULT_MAX_RESULT_CHARS,
      omission: "middle",
      estimate: estimateTokens,
    };
  }
  const resolved: ToolResultBudgetEnforcement =
    budgetOrPolicy ?? { ...resolveToolResultBudgetPolicy(undefined), estimate: estimateTokens };
  const maxResult =
    typeof resolved.maxResult === "number" && Number.isFinite(resolved.maxResult) && resolved.maxResult > 0
      ? Math.floor(resolved.maxResult)
      : resolved.unit === "chars"
        ? DEFAULT_TOOL_RESULT_MAX_RESULT_CHARS
        : DEFAULT_TOOL_RESULT_MAX_RESULT_TOKENS;
  return {
    unit: resolved.unit,
    budget: resolved.budget,
    maxResult,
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
  const cost = (text: string): number => (policy.unit === "chars" ? text.length : policy.estimate(text));
  const total = (): number => out.reduce((s, i) => s + cost(i.content), 0);
  const unitLabel = policy.unit === "chars" ? "chars" : "tokens";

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

  // One shrink step keeps head/tail per the omission strategy and preserves
  // the artifact pointer so the full body stays retrievable.
  const shrinkOne = async (index: number, limitLabel: string, reasonLabel: string): Promise<boolean> => {
    const item = out[index]!;
    if (elided.has(index)) return false;
    const ref = await artifactFor(item);
    const pointer = ref ? `full output in artifact ${ref} — use read_artifact` : "full result unavailable: artifact write failed";

    // Halve the inline allowance each round (capped by the standard stub
    // size on the first pass); reserve room for the marker itself.
    const firstCap = INLINE_HEAD + INLINE_TAIL;
    const allowance = Math.max(0, Math.min(firstCap, Math.floor(item.content.length / 2)));
    const omittedEstimate = Math.max(0, item.content.length - allowance);
    const markerText = `[... ~${omittedEstimate.toLocaleString()} chars omitted; ${reasonLabel} ${limitLabel}; ${pointer} ...]`;
    const roomForBody = allowance - markerText.length - 8;

    if (roomForBody < 200) {
      item.content = `[inline result elided by ${reasonLabel} ${limitLabel}; ${pointer}]`;
      elided.add(index);
      return true;
    }

    const headAllowance = policy.omission === "tail" ? roomForBody : Math.floor((roomForBody * 4) / 5);
    const tailAllowance = policy.omission === "tail" ? 0 : roomForBody - headAllowance;
    const headEnd = snapHeadLineEnd(item.content, headAllowance);
    const tailStart = tailAllowance > 0 ? snapTailLineStart(item.content, tailAllowance) : item.content.length;
    if (tailStart > headEnd && tailAllowance > 0) {
      item.content = `${item.content.slice(0, headEnd)}\n\n${markerText}\n\n${item.content.slice(tailStart)}`;
    } else {
      item.content = `${item.content.slice(0, headEnd)}\n\n${markerText}`;
    }
    return true;
  };

  // Per-result ceiling first: one giant result is bounded even when the turn
  // aggregate has room, so CJK/high-density dumps cannot dominate a request.
  const perResultLabel = `${policy.maxResult.toLocaleString()} ${unitLabel}`;
  for (let i = 0; i < out.length; i++) {
    for (let guard = 0; guard < 10_000 && !elided.has(i) && cost(out[i]!.content) > policy.maxResult; guard++) {
      if (!(await shrinkOne(i, perResultLabel, "single tool-result limit"))) break;
    }
  }

  const budgetLabel = `${policy.budget.toLocaleString()} ${unitLabel}`;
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
    if (!(await shrinkOne(best, budgetLabel, "turn tool-result budget"))) break;
  }
  return out;
}

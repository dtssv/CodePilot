// Undo granularity decision for the prompt composer: when a mutation should
// snapshot the prior state. Typing coalesces
// per word — a whitespace char or a broken typing chain pushes, continuation
// of the same word does not — so one undo removes one word, not one
// keystroke. Everything else (deletes, pastes, completions) is atomic.

/** True when the mutation should push a pre-mutation undo snapshot.
 * `typed` is the inserted text for typing mutations, undefined otherwise;
 * `chainActive` is whether the previous mutation was same-word typing. */
export function shouldPushUndoSnapshot(typed: string | undefined, chainActive: boolean): boolean {
  if (typed === undefined) return true; // non-typing mutation — atomic
  if (typed.length > 1) return true; // paste/chunk insert — one atomic unit
  return /\s/.test(typed) || !chainActive;
}

/** True when the typing chain continues after this mutation — drives the
 * coalescing decision for the NEXT keystroke. */
export function typingChainContinues(typed: string | undefined): boolean {
  return typed !== undefined && typed.length === 1 && !/\s/.test(typed);
}

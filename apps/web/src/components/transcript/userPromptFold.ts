/** Long user prompts fold the way the desktop timeline does: past 12 lines the
 * bubble shows the first 8, so a fold always hides several lines. */
export const USER_PROMPT_FOLD_OVER = 12;
export const USER_PROMPT_FOLD_SHOW = 8;

export function userPromptNeedsFold(lines: number): boolean {
  return lines > USER_PROMPT_FOLD_OVER;
}

export function userPromptLineCount(scrollHeight: number, lineHeight: number): number {
  if (!(lineHeight > 0) || !(scrollHeight > 0)) return 0;
  return Math.max(1, Math.round(scrollHeight / lineHeight));
}

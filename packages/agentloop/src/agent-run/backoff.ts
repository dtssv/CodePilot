/** Shared exponential backoff for provider-attempt retries: 1.5s doubling
 * capped at 8s, then ±10% jitter. The cap keeps a stuck provider from stalling
 * a turn; the jitter decorrelates concurrent sessions retrying the same
 * provider so they stop hammering it in lockstep. Both consumers seal their
 * own ladder position as the exponent. */
export function backoffDelayMs(exponent: number, random: () => number = Math.random): number {
  const exponentialMs = Math.min(8_000, 1_500 * 2 ** exponent);
  return exponentialMs * (0.9 + random() * 0.2);
}

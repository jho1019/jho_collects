// Phase-2 executor limits, fixed now so the design and the code agree.
// There is NO executor in phase 1; nothing imports these to send anything.
//
// One run processes approved rows oldest-first, at most EXECUTOR_MAX_PER_RUN
// of them, dry-run by default. 10 is also the Trading EndItems per-call
// maximum, so a default run of legacy ends is exactly one eBay call.

export const EXECUTOR_MAX_PER_RUN = 10;
export const EXECUTOR_HARD_MAX_PER_RUN = 25;
/** Trading EndItems accepts at most 10 items per call (eBay's documented limit). */
export const TRADING_END_ITEMS_MAX = 10;

/** A requested per-run cap, clamped to [1, EXECUTOR_HARD_MAX_PER_RUN]; default EXECUTOR_MAX_PER_RUN. */
export function executorCap(requested?: number | null): number {
  if (requested === undefined || requested === null || !Number.isInteger(requested) || requested < 1) return EXECUTOR_MAX_PER_RUN;
  return Math.min(requested, EXECUTOR_HARD_MAX_PER_RUN);
}

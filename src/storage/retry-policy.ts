/**
 * Windows retry policy — one backoff schedule for every writer that parks.
 *
 * @remarks
 * Two storage modules meet the same transient handle-holder on win32:
 * `atomic-write.ts` renames a temp file over its destination while an antivirus
 * scan or a search indexer holds the target, and `lock.ts` creates and removes
 * the lock directory. Both retried on hand-copied copies of this schedule, and
 * both headers pointed at each other to admit it ("mirrors the constants at the
 * top of ..."), which is a policy stated twice and free to drift — the two loops
 * had already begun to index it differently (`attempt - 1` against `attempts`).
 *
 * ADR-0036 records the numbers as the storage layer's one policy: a 50 ms first
 * park doubled per attempt under ±25% jitter, with a 300 ms ceiling so a
 * persistent handle surfaces as a retryable conflict instead of parking the CLI
 * indefinitely.
 */

/** Total attempts, including the first, before a persistent handle is reported. */
export const WINDOWS_RETRY_ATTEMPTS = 5;

/** Ceiling on any single park, in milliseconds. */
export const WINDOWS_RETRY_MAX_DELAY_MS = 300;

/** First park, in milliseconds; doubled per attempt up to the ceiling. */
const WINDOWS_RETRY_INITIAL_DELAY_MS = 50;

/** Growth factor per attempt. */
const WINDOWS_RETRY_MULTIPLIER = 2;

/**
 * Fraction of the base delay a park may move either way, so two waiters on the
 * same target do not wake in lockstep and collide again.
 */
const WINDOWS_RETRY_JITTER = 0.25;

/**
 * Park duration for one 1-based retry attempt: exponential growth from the
 * 50 ms first park, ±25% jitter, clamped to {@link WINDOWS_RETRY_MAX_DELAY_MS}.
 *
 * @param attempt - `1` for the first retry, up to {@link WINDOWS_RETRY_ATTEMPTS}
 * @returns Milliseconds to wait before that attempt
 *
 * @example
 * ```typescript
 * // 1st retry asks for 37.5–62.5 ms, the 4th and 5th are clamped to 300 ms
 * const ms = windowsRetryDelay(attempt);
 * ```
 */
export function windowsRetryDelay(attempt: number): number {
  const base = WINDOWS_RETRY_INITIAL_DELAY_MS * Math.pow(WINDOWS_RETRY_MULTIPLIER, attempt - 1);
  const jitterAmount = base * WINDOWS_RETRY_JITTER;
  return Math.min(WINDOWS_RETRY_MAX_DELAY_MS, base + (Math.random() * 2 - 1) * jitterAmount);
}

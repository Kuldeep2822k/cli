/**
 * Score Normalization
 *
 * @remarks
 * The one clamp-and-round implementation for assessment scores and mastery
 * values. It is a leaf module on purpose: the mastery engine, the storage
 * loader and the CLI read models all need the same arithmetic, and none of
 * them may import each other just to agree on it (WS4-008).
 *
 * The rule is fixed by INV-21: a score is clamped to `[0.0, 1.0]` and rounded
 * to four decimal places. A change here changes the stored `topic_mastery`,
 * the computed mastery and the reported average together, which is what keeps
 * `valid-topic-mastery` from reporting drift after a rounding change.
 */

/**
 * Whether a raw value can be read as a score.
 *
 * @param val - Raw score input from frontmatter or a caller
 * @returns `true` for a finite number, or a non-empty string that parses to a
 * finite number
 *
 * @remarks
 * This is the predicate {@link normalizeScoreOr} needs to tell "the value was
 * zero" from "the value was unreadable": `normalizeScore` answers `0` for
 * both, while the loader's fallback contract must preserve the difference.
 */
export function isScoreInput(val: unknown): boolean {
  if (typeof val === 'number') return Number.isFinite(val);
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed.length > 0 && Number.isFinite(Number(trimmed));
  }
  return false;
}

/**
 * Normalizes a score or mastery value by clamping between `0.0` and `1.0` and
 * rounding to 4 decimal places.
 *
 * @remarks
 * - Coerces finite numeric strings.
 * - Clamps negative values to `0.0` and values greater than `1.0` to `1.0`.
 * - Safely returns `0.0` for `NaN`, `null`, `undefined`, non-numeric strings,
 *   or non-finite values.
 *
 * @param val - Raw score input
 * @returns Normalized score floating-point value clamped to `[0.0, 1.0]` with
 * 4 decimal precision
 *
 * @example
 * ```typescript
 * normalizeScore(0.85432); // 0.8543
 * normalizeScore('0.9');    // 0.9
 * normalizeScore(-0.5);     // 0
 * normalizeScore('invalid');// 0
 * ```
 */
export function normalizeScore(val: unknown): number {
  if (!isScoreInput(val)) return 0;
  const parsed = typeof val === 'number' ? val : Number(String(val).trim());
  const clamped = Math.max(0, Math.min(1, parsed));
  return Math.round(clamped * 10000) / 10000;
}

/**
 * Normalizes a score, preserving a caller-supplied fallback for unreadable input.
 *
 * @param val - Raw score input
 * @param fallback - Value returned unchanged when `val` cannot be read as a score
 * @returns The normalized score, or `fallback` for invalid input
 *
 * @remarks
 * The storage loader owns a stricter reading than the engine: an unreadable
 * `topic_mastery` must become its documented default, and that default is
 * returned *without* clamping. Everything else about the arithmetic is
 * identical to {@link normalizeScore}, so the two can no longer drift.
 *
 * @example
 * ```typescript
 * normalizeScoreOr(0.85432, 0); // 0.8543
 * normalizeScoreOr('not-a-number', 0.5); // 0.5
 * ```
 */
export function normalizeScoreOr(val: unknown, fallback: number): number {
  return isScoreInput(val) ? normalizeScore(val) : fallback;
}

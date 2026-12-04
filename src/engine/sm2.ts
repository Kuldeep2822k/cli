/**
 * SM-2 Spaced Repetition Scheduling Engine
 *
 * @remarks
 * Implements SuperMemo-2 (SM-2) spaced repetition algorithm for scheduling topic reviews.
 * Computes interval expansions, ease factor deltas, lapse counters, and due dates.
 *
 * @see {@link https://www.supermemo.com/en/archives1990-2015/english/ol/sm2} SuperMemo SM-2 Specification
 */

import { Review } from '../types';
// The neutral diagnostic module below both layers (P3-12): the engine must
// not import the validation layer while validation rules import the engine.
import { formatDiagnosticValue } from '../diagnostic-value';

/**
 * Ceiling on a computed `interval_days`, in days (100 years).
 *
 * @remarks
 * The SM-2 multiply is unbounded, so an interval needs a policy ceiling or it grows
 * without end. 36500 days is that ceiling — the conventional SRS cap — and it is not
 * the limit of `Date` itself: the representable range is plus or minus `8.64e15`
 * milliseconds from the epoch, roughly 100 million days, so a 36500-day interval is
 * still an ordinary date. The calendar limit is the backstop the cap keeps the
 * schedule away from, not the number the cap was computed from: left uncapped, a long
 * review history eventually crosses it, `formatLocalDateOnly` writes `NaN-NaN-NaN` into
 * `due_at`, and no validator can repair that. {@link computeDueDate} refuses a day count
 * that leaves the range as the second line of defence for callers that bypass this cap.
 * Capping here means a long-lived note degrades to a 100-year interval instead of a
 * corrupt date (INV-17).
 */
const MAX_INTERVAL_DAYS = 36500;

/**
 * Calculates the delta adjustment to the ease factor based on review quality.
 *
 * @remarks
 * Uses the canonical SM-2 formula:
 * `ΔEF = 0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02)`
 *
 * Quality ratings:
 * - 5: Perfect response (+0.10)
 * - 4: Correct response after a hesitation (+0.00)
 * - 3: Correct response recalled with serious difficulty (-0.14)
 * - 2: Incorrect response; where the correct one seemed easy to recall (-0.32)
 * - 1: Incorrect response; the correct one remembered (-0.54)
 * - 0: Complete blackout (-0.80)
 *
 * @param quality - Review quality rating (integer from 0 to 5)
 * @returns Ease factor delta adjustment
 * @throws {Error} If quality is not an integer between 0 and 5
 *
 * @example
 * ```typescript
 * calculateEaseFactorDelta(5); // 0.1
 * calculateEaseFactorDelta(3); // -0.14
 * ```
 */
function calculateEaseFactorDelta(quality: number): number {
  if (quality < 0 || quality > 5 || !Number.isInteger(quality)) {
    throw new Error(`Invalid quality: must be integer 0-5, got ${quality}`);
  }
  return 0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02);
}

/**
 * Rounds a floating-point number using positive decimal half-up rounding (ties round towards +infinity).
 *
 * @param value - Numeric value to round
 * @param decimals - Number of decimal places to preserve
 * @returns Rounded numeric value
 *
 * @remarks
 * Multiplies by 10^decimals and adds epsilon to round ties upwards.
 *
 * @example
 * ```typescript
 * roundHalfUp(2.54567, 4); // 2.5457
 * ```
 */
function roundHalfUp(value: number, decimals: number): number {
  const multiplier = Math.pow(10, decimals);
  return Math.round(value * multiplier + 1e-10) / multiplier;
}

/**
 * Computes the next SM-2 spaced repetition state following a completed review.
 *
 * @remarks
 * Scheduling behavior:
 * - If `quality < 3` (review failure):
 *   - `repetition` resets to `0`
 *   - `interval_days` resets to `1`
 *   - `lapses` increments by 1 (only if topic had prior repetitions)
 * - If `quality >= 3` (successful review):
 *   - `repetition` increments by 1
 *   - `interval_days` becomes 1 for rep 1, 6 for rep 2, or `round(interval * ease_factor)` for rep > 2
 * - `ease_factor` updates by `calculateEaseFactorDelta(quality)`, clamped to a minimum of 1.3
 *
 * @param current - Stored review state (ease_factor, interval_days, repetition,
 * lapses). The field values are untrusted — raw frontmatter reaches this
 * untyped — and the precondition block below refuses garbage by name (ADR-0021).
 * @param quality - Review quality rating integer (0 - 5)
 * @returns Updated Partial review state with new intervals, ease factor, and counters
 * @throws {Error} If quality is out of bounds or current state fields are invalid
 *
 * @example
 * ```typescript
 * const next = processReview({ ease_factor: 2.5, interval_days: 1, repetition: 0 }, 5);
 * // returns { ease_factor: 2.6, interval_days: 1, repetition: 1, lapses: 0, last_quality: 5 }
 * ```
 */
function processReview(
  current: Omit<Partial<Review>, 'ease_factor' | 'interval_days' | 'repetition' | 'lapses'> & {
    ease_factor?: unknown;
    interval_days?: unknown;
    repetition?: unknown;
    lapses?: unknown;
  },
  quality: number,
): Partial<Review> {
  // Validate quality
  if (!Number.isInteger(quality) || quality < 0 || quality > 5) {
    throw new Error(`Invalid quality: must be an integer 0-5, got ${formatDiagnosticValue(quality)}`);
  }

  const {
    ease_factor = 2.5,
    interval_days = 1,
    repetition = 0,
    lapses = 0,
  } = current;

  // Validate current state. The values arrive untyped from raw frontmatter, so
  // each guard leads with a `typeof` check: the range tests alone do not refuse
  // a stored scalar that is not a number — `"soon" < 1` and `true < 1` are both
  // false — and the value would reach the schedule and store a NaN interval
  // (INV-17).
  if (typeof ease_factor !== 'number' || !Number.isFinite(ease_factor) || ease_factor < 1.3) {
    throw new Error(`Invalid ease_factor: must be a finite number >= 1.3, got ${formatDiagnosticValue(ease_factor)}`);
  }
  if (typeof interval_days !== 'number' || !Number.isFinite(interval_days) || interval_days < 1) {
    throw new Error(`Invalid interval_days: must be a finite number >= 1, got ${formatDiagnosticValue(interval_days)}`);
  }
  if (typeof repetition !== 'number' || !Number.isInteger(repetition) || repetition < 0) {
    throw new Error(`Invalid repetition: must be a non-negative integer, got ${formatDiagnosticValue(repetition)}`);
  }
  // Lapses is an incrementing count. A non-integer or negative value is
  // invalid outright. The exact safe-integer ceiling remains valid on a
  // successful review, which does not increment lapses.
  if (typeof lapses !== 'number' || !Number.isInteger(lapses) || lapses < 0) {
    throw new Error(`Invalid lapses: must be a non-negative integer, got ${formatDiagnosticValue(lapses)}`);
  }
  if (lapses > Number.MAX_SAFE_INTEGER) {
    throw new Error(`Invalid lapses: must be an integer >= 0 and <= ${Number.MAX_SAFE_INTEGER}, got ${formatDiagnosticValue(lapses)}`);
  }
  // `repetition` is incremented unconditionally on a successful review, so its
  // ceiling must be enforced upfront (same rationale as before #547).
  if (repetition > Number.MAX_SAFE_INTEGER - 1) {
    throw new Error(`Invalid repetition: must be an integer >= 0 and <= ${Number.MAX_SAFE_INTEGER - 1}, got ${formatDiagnosticValue(repetition)}`);
  }

  let newRepetition: number;
  let newInterval: number;
  let newEaseFactor: number;
  let newLapses = lapses;

  // Quality < 3: reset
  if (quality < 3) {
    // Lapse only if this was a previously learned topic
    if (repetition > 0) {
      // The lapse increment must not overflow the safe-integer ceiling:
      // `Number.MAX_SAFE_INTEGER + 1` is exactly `2 ** 53`, and one more
      // step stays `2 ** 53`, so the increment would silently no-op.
      if (lapses >= Number.MAX_SAFE_INTEGER) {
        throw new Error(`Invalid lapses: must be an integer >= 0 and <= ${Number.MAX_SAFE_INTEGER - 1}, got ${formatDiagnosticValue(lapses)}`);
      }
      newLapses += 1;
    }
    newRepetition = 0;
    newInterval = 1;
  } else {
    // Successful review
    newRepetition = repetition + 1;

    if (newRepetition === 1) {
      newInterval = 1;
    } else if (newRepetition === 2) {
      newInterval = 6;
    } else {
      newInterval = Math.round(interval_days * ease_factor);
    }

    // Ensure minimum interval of 1
    newInterval = Math.max(1, newInterval);
  }

  // Update ease factor
  const delta = calculateEaseFactorDelta(quality);
  newEaseFactor = ease_factor + delta;
  newEaseFactor = Math.max(1.3, newEaseFactor);
  newEaseFactor = roundHalfUp(newEaseFactor, 4);

  // The inputs are finite, but the arithmetic is not unconditionally finite: a
  // stored interval near `Number.MAX_VALUE` multiplied by an ease factor >= 1.3
  // overflows INV-17's multiply, and `roundHalfUp` overflows scaling an ease
  // factor above ~1.8e304 by `10 ** 4` (INV-15). Refuse a non-finite result the
  // same way as a non-finite input — ADR-0021 names the field rather than
  // clamping, and the value must never reach the note as `Infinity`.
  if (!Number.isFinite(newInterval)) {
    throw new Error(`Invalid interval_days: computed non-finite value, got ${formatDiagnosticValue(newInterval)}`);
  }
  // A finite interval is not automatically a representable date: the multiply above
  // is unbounded, so a long review history reaches `due_at: 84755-11-24` and then
  // `NaN-NaN-NaN`. Clamp rather than throw — a decade-scale schedule is a legal,
  // recoverable state, and the persisted date must stay a real calendar day.
  if (newInterval > MAX_INTERVAL_DAYS) {
    newInterval = MAX_INTERVAL_DAYS;
  }
  if (!Number.isFinite(newEaseFactor)) {
    throw new Error(`Invalid ease_factor: computed non-finite value, got ${formatDiagnosticValue(newEaseFactor)}`);
  }

  return {
    ease_factor: newEaseFactor,
    interval_days: newInterval,
    repetition: newRepetition,
    lapses: newLapses,
    last_quality: quality,
  };
}

/**
 * Formats a JavaScript Date object into a local date-only string (`YYYY-MM-DD`).
 *
 * @param date - Date to format
 * @returns Formatted date string (e.g. `'2026-08-24'`)
 *
 * @remarks
 * Zero-pads single digit calendar months and days.
 *
 * @example
 * ```typescript
 * const formatted = formatLocalDateOnly(new Date('2026-08-24T12:00:00Z'));
 * ```
 */
function formatLocalDateOnly(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Parses a stored calendar day or instant into a `Date`.
 *
 * @param raw - A `Date`, a date-only `YYYY-MM-DD` string, or any parseable date string
 * @returns A local-midnight `Date` for a date-only value, the parsed instant for other
 *   strings, or `null` when the value is empty or unparseable
 *
 * @remarks
 * One parser for both the write path (`computeDueDate`) and the read path
 * (`normalizeDueDate`): a date-only `due_at` is a **local** calendar day. Parsing
 * it with `new Date('YYYY-MM-DD')` reads UTC midnight and hides a topic due today
 * from every timezone east of UTC until 00:00 UTC. The local constructor is the
 * only branch that keeps the stored day and the displayed day the same.
 */
function parseCalendarDay(raw: string | Date): Date | null {
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return null;
    // Clone and zero the local time; the year/month/day constructor maps years
    // 0-99 to 1900-1999, so a legitimate `Date` with local year 99 would move a
    // century. `setHours` preserves the calendar day the caller gave us.
    const date = new Date(raw.getTime());
    date.setHours(0, 0, 0, 0);
    return date;
  }
  // A caller that bypassed the exported type (an epoch number, a frontmatter
  // value of another type) has no calendar day; return null rather than
  // dereferencing `.trim()` on it.
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [year = 0, month = 1, day = 1] = trimmed.split('-').map(Number);
    // `new Date(year, ...)` maps years 0-99 to 1900-1999, and for year 0 it
    // normalises 0000-02-29 (a valid leap day) to March 1 before a later
    // `setFullYear(0)` can repair the month/day. Build on a neutral date and set
    // all three components together, then validate the result.
    const date = new Date(2000, 0, 1);
    date.setFullYear(year, month - 1, day);
    date.setHours(0, 0, 0, 0);
    // The constructor normalises an impossible day (2026-02-30 -> 2026-03-02).
    // A stored due date that names no real calendar day has no schedule to
    // advance; reject it in the one parser both paths use.
    if (
      date.getFullYear() !== year ||
      date.getMonth() !== month - 1 ||
      date.getDate() !== day
    ) {
      return null;
    }
    return date;
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Computes a target review due date by advancing calendar days in the local timezone.
 *
 * @remarks
 * Performs calendar arithmetic in the local timezone to avoid daylight saving shift
 * discrepancies; `AGENTS.md` requires that this stay local `setDate` math rather than
 * UTC millisecond arithmetic.
 *
 * Two baselines are supported: a `Date` (what `review` passes), and a **date-only**
 * `YYYY-MM-DD` string, read as a local calendar day. Any other string is parsed as an
 * instant, so west of UTC its local calendar day can be the one *before* the stamped
 * date and the result lands a day early. Epoch numbers are excluded for that reason —
 * a bare millisecond count has no local calendar day to advance.
 *
 * @param fromDate - Local baseline: a `Date`, or a date-only `YYYY-MM-DD` string
 * @param days - Number of calendar days to advance
 * @returns Resulting due Date object
 *
 * @example
 * ```typescript
 * const dueDate = computeDueDate('2026-08-20', 6);
 * ```
 */
function computeDueDate(fromDate: Date | string, days: number): Date {
  const parsed = parseCalendarDay(fromDate);
  if (parsed === null) {
    throw new Error(`Invalid baseline date: ${formatDiagnosticValue(fromDate)}`);
  }
  const due = new Date(parsed.getTime());
  // Perform calendar arithmetic in local timezone to avoid cross-DST shift bugs
  due.setDate(due.getDate() + days);
  // Defense in depth for callers that bypass `processReview`'s cap: `setDate` past
  // the `Date` range yields an invalid date, and `formatLocalDateOnly` would then
  // persist `NaN-NaN-NaN`. Refuse it here, at the one place a due date is built.
  if (Number.isNaN(due.getTime())) {
    throw new Error(`Invalid days: advancing the due date by ${formatDiagnosticValue(days)} days leaves the representable calendar range`);
  }
  return due;
}

export {
  MAX_INTERVAL_DAYS,
  calculateEaseFactorDelta,
  processReview,
  computeDueDate,
  parseCalendarDay,
  formatLocalDateOnly,
  roundHalfUp,
};

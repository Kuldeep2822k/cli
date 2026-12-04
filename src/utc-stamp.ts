/**
 * UTC ID Timestamps
 *
 * @remarks
 * PALEE mints three kinds of identifier from a whole-second UTC stamp:
 * lock ids (`L-YYYYMMDDTHHMMSS-<hex>`), session ids
 * (`S-YYYYMMDDTHHMMSS-<hex>`) and topic ids (`T-YYYYMMDD-HHMMSS-<hex>`).
 * They used to carry three copies of the formatting rule in two separator
 * spellings (WS4-010); this module owns the stamp so a precision or separator
 * change has one home.
 *
 * The separator is a parameter rather than a second format: `T` for the
 * lock/session spelling and `-` for the topic-id spelling that the ID policy
 * (`src/engine/topic-id.ts`) accepts.
 */

/** Separator between the date and time halves of a UTC stamp. */
export type UtcStampSeparator = 'T' | '-';

/**
 * Formats a Date as a whole-second UTC stamp (`YYYYMMDDTHHMMSS` or
 * `YYYYMMDD-HHMMSS`).
 *
 * @param date - Instant to format; read through the UTC getters
 * @param separator - `T` for the lock/session spelling, `-` for topic ids
 * @returns Zero-padded UTC stamp with the requested separator
 *
 * @remarks
 * Whole-second resolution is deliberate: the random suffix supplies the
 * entropy that separates two ids minted in the same second. Reading the UTC
 * getters (rather than slicing an ISO string) keeps the basis explicit in one
 * place and makes the output independent of the host timezone.
 *
 * @example
 * ```typescript
 * utcStamp(new Date('2026-08-30T12:00:05Z'), 'T'); // '20260830T120005'
 * utcStamp(new Date('2026-08-30T12:00:05Z'), '-'); // '20260830-120005'
 * ```
 */
export function utcStamp(date: Date, separator: UtcStampSeparator = 'T'): string {
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  const hours = String(date.getUTCHours()).padStart(2, '0');
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  const seconds = String(date.getUTCSeconds()).padStart(2, '0');
  return `${year}${month}${day}${separator}${hours}${minutes}${seconds}`;
}

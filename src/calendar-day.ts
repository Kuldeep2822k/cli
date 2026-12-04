/**
 * Local Calendar-Day Formatting
 *
 * @remarks
 * The one implementation of the `YYYY-MM-DD` local-calendar spelling. The
 * engine's scheduling code (`formatLocalDateOnly`) and the storage memory
 * writer (`formatDateOnly`) used to carry byte-identical copies; a timezone
 * fix or a padding change had to be made twice (WS4-012).
 *
 * This is a leaf module so neither the engine nor storage has to import the
 * other to share the formatter.
 */

/**
 * Formats a JavaScript Date object into a local date-only string (`YYYY-MM-DD`).
 *
 * @param date - Date to format
 * @returns Formatted date string (e.g. `'2026-08-24'`)
 *
 * @remarks
 * Uses local-time getters (`getFullYear`, `getMonth`, `getDate`) deliberately:
 * `due_at` is a local calendar day, not a UTC instant, so a date built with
 * `setDate` arithmetic keeps the day the learner experienced across DST.
 * The result is zero-padded.
 *
 * @example
 * ```typescript
 * const formatted = formatLocalDateOnly(new Date('2026-08-24T12:00:00Z'));
 * ```
 */
export function formatLocalDateOnly(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Deterministic Finding Order
 * One comparator for every validation rule
 *
 * @remarks
 * A rule must return its findings in an order that does not depend on how the
 * context was assembled, so two runs over the same vault compare equal and the
 * JSON payload is reproducible (`ValidationRule` contract; ADR-0026 on tests
 * that assert order rather than "some order"). The layer had two answers:
 * most rules compared strings with code-unit `<`, while `safe-vault-paths` and
 * `valid-topic-mastery` used `String.prototype.localeCompare`. Those disagree
 * for any non-ASCII name — and `localeCompare` additionally varies with the
 * host locale, which is the one thing a deterministic report cannot do (#548
 * A34).
 *
 * Code-unit order is the order `[...].sort()` gives a string array, so a reader
 * comparing the output of two rules does not have to know which comparator the
 * rule chose.
 */

/**
 * Compares two strings by UTF-16 code unit.
 *
 * @param a - First string
 * @param b - Second string
 * @returns `-1`, `0`, or `1`, suitable as an `Array.prototype.sort` comparator
 *
 * @example
 * ```typescript
 * issues.sort((a, b) => compareCodeUnits(a.file ?? '', b.file ?? ''));
 * ```
 */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

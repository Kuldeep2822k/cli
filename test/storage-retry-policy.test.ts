import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  WINDOWS_RETRY_ATTEMPTS,
  WINDOWS_RETRY_MAX_DELAY_MS,
  windowsRetryDelay,
} from '../src/storage/retry-policy';

/**
 * Bands each attempt's park must fall in, written by hand from the policy rather
 * than derived from the module under test (ADR-0026): a 50 ms first park doubled
 * per attempt under ±25% jitter, clamped at 300 ms.
 *
 * `lock.ts`'s acquisition loops pin the same bands from the outside by recording
 * `Atomics.wait`; this pins the schedule itself, on every platform, so the
 * win32-only call sites cannot leave the shared helper unexercised.
 */
const PARK_BANDS: ReadonlyArray<readonly [min: number, max: number]> = [
  [37.5, 62.5],
  [75, 125],
  [150, 250],
  [300, 300],
  [300, 300],
];

describe('Windows retry policy (#548 A10)', () => {
  it('declares the budget and the ceiling the storage layer waits on', () => {
    assert.strictEqual(WINDOWS_RETRY_ATTEMPTS, 5);
    assert.strictEqual(WINDOWS_RETRY_MAX_DELAY_MS, 300);
  });

  it('doubles from a 50 ms first park under ±25% jitter, then stays at the ceiling', () => {
    for (let attempt = 1; attempt <= WINDOWS_RETRY_ATTEMPTS; attempt++) {
      const band = PARK_BANDS[attempt - 1];
      // The band table is declared for exactly the budget's length; the guard keeps
      // `noUncheckedIndexedAccess` happy and fails loudly if the budget grows.
      assert.ok(band !== undefined, `attempt ${attempt} has no documented band`);
      for (let round = 0; round < 25; round++) {
        const delay = windowsRetryDelay(attempt);
        assert.ok(
          delay >= band[0] && delay <= band[1],
          `attempt ${attempt} asked for ${delay}ms, outside ${band[0]}..${band[1]}`
        );
      }
    }
  });

  it('never exceeds the ceiling however far the attempt index runs', () => {
    // `windowsRetryDelay` is exported and its argument is not clamped; a caller that
    // ran past the budget would otherwise ask for an unbounded park.
    for (const attempt of [WINDOWS_RETRY_ATTEMPTS + 1, 12, 40]) {
      assert.ok(windowsRetryDelay(attempt) <= WINDOWS_RETRY_MAX_DELAY_MS);
    }
  });
});

/**
 * Shared date and ID-stamp helpers (WS4-010, WS4-012).
 *
 * `formatDateOnly` and `formatLocalDateOnly` were byte-identical copies in two
 * layers. They are now one function object, which this test pins directly.
 * The three ID builders share one UTC stamp; their formats stay different on
 * purpose, so the shapes are pinned separately.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert';
import { formatDateOnly } from '../src/storage/hot-index';
import { formatLocalDateOnly } from '../src/engine/sm2';
import { utcStamp } from '../src/utc-stamp';
import { generateSessionId } from '../src/storage/sessions';
import { generateTopicId } from '../src/engine/topic-id';

describe('one local-calendar formatter (WS4-012)', () => {
  test('formatDateOnly is the same function object as formatLocalDateOnly', () => {
    assert.strictEqual(
      formatDateOnly,
      formatLocalDateOnly,
      'the storage and engine names must be aliases of one implementation, not two bodies',
    );
  });

  test('the shared formatter reports the local calendar day, zero-padded', () => {
    assert.strictEqual(formatLocalDateOnly(new Date(2026, 0, 2, 23, 59, 59)), '2026-01-02');
    assert.strictEqual(formatLocalDateOnly(new Date(2026, 11, 31, 0, 0, 0)), '2026-12-31');
  });
});

describe('one UTC ID stamp (WS4-010)', () => {
  test('utcStamp formats a whole-second UTC stamp with either separator', () => {
    const date = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
    assert.strictEqual(utcStamp(date, 'T'), '20260102T030405');
    assert.strictEqual(utcStamp(date, '-'), '20260102-030405');
    assert.strictEqual(utcStamp(date), '20260102T030405', 'the separator defaults to the lock/session spelling');
  });

  test('utcStamp reads UTC, never the host timezone', () => {
    // 02:00 in UTC+05:30 is the previous UTC day; the stamp must say so
    // regardless of where this test runs.
    const date = new Date('2026-01-01T02:00:00+05:30');
    assert.strictEqual(utcStamp(date, 'T'), '20251231T203000');
  });

  test('session and topic ids keep their documented shapes and entropy width', () => {
    assert.match(generateSessionId(), /^S-\d{8}T\d{6}-[0-9a-f]{8}$/);
    assert.match(generateTopicId(), /^T-\d{8}-\d{6}-[0-9a-f]{8}$/);
  });
});

/**
 * The JSON boundary helpers (WS4-007).
 *
 * One error envelope, one mastery spelling pair, one `due_at` output type.
 * These are unit pins so a future command cannot invent a fourth spelling
 * without touching the shared module.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert';
import { dueAtIso, errorEnvelope, masteryFields } from '../src/cli/json-contract';
import { normalizeDueDate } from '../src/application/due-topics';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describe('JSON boundary contract (WS4-007)', () => {
  test('masteryFields emits the canonical key and the deprecated alias with one value', () => {
    const fields = masteryFields(0.8543);
    assert.deepStrictEqual(fields, { mastery: 0.8543, topic_mastery: 0.8543 });
    assert.strictEqual(fields.mastery, fields.topic_mastery);
  });

  test('errorEnvelope always carries status and error, and required fields win over extras', () => {
    assert.deepStrictEqual(errorEnvelope('boom'), { status: 'error', error: 'boom' });
    assert.deepStrictEqual(errorEnvelope('boom', { remedy: 'try this' }), {
      remedy: 'try this',
      status: 'error',
      error: 'boom',
    });
    const protectedFields = errorEnvelope('real', { status: 'ok', error: 'spoofed' });
    assert.strictEqual(protectedFields.status, 'error');
    assert.strictEqual(protectedFields.error, 'real');
  });

  test('dueAtIso accepts a date-only string, an ISO timestamp and a Date', () => {
    const dateOnly = dueAtIso('2026-12-04');
    assert.ok(dateOnly !== null && ISO.test(dateOnly), `expected an ISO string, got ${dateOnly}`);
    assert.strictEqual(
      dateOnly,
      normalizeDueDate('2026-12-04')?.toISOString(),
      'the boundary conversion must agree with the shared due-date reader',
    );

    const timestamp = '2026-12-04T05:30:00.000Z';
    assert.strictEqual(dueAtIso(timestamp), timestamp);

    const date = new Date('2026-12-04T05:30:00.000Z');
    assert.strictEqual(dueAtIso(date), date.toISOString());
  });

  test('dueAtIso returns null for absent and unreadable values', () => {
    for (const raw of [null, undefined, '', 'not-a-date']) {
      assert.strictEqual(dueAtIso(raw), null, `${String(raw)} must not become an invalid timestamp`);
    }
  });
});

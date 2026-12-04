import { test, describe } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { normalizeDueDate, compareDue, partitionDue } from '../src/application/due-topics';
import { withoutCoverage, CLI_SPAWN_TIMEOUT_MS } from './cli-spawn-env';

const root = path.resolve(__dirname, '..');

describe('normalizeDueDate', () => {
  test('returns null for absent/empty values', () => {
    assert.strictEqual(normalizeDueDate(null), null);
    assert.strictEqual(normalizeDueDate(undefined), null);
    assert.strictEqual(normalizeDueDate(''), null);
  });

  test('returns null for unparseable date strings', () => {
    assert.strictEqual(normalizeDueDate('not-a-date'), null);
  });

  test('returns null for a date-only value that names no real calendar day', () => {
    // A schedule must not silently move to a date the note never named.
    assert.strictEqual(normalizeDueDate('2026-02-30'), null);
    assert.strictEqual(normalizeDueDate('2026-13-01'), null);
    assert.strictEqual(normalizeDueDate('2026-04-31'), null);
  });

  test('reads a date-only value as a local calendar day', () => {
    const d = normalizeDueDate('2026-01-15');
    assert.ok(d instanceof Date);
    assert.strictEqual(d.getFullYear(), 2026);
    assert.strictEqual(d.getMonth(), 0);
    assert.strictEqual(d.getDate(), 15);
    assert.strictEqual(d.getHours(), 0);
  });

  test('parses a full ISO timestamp as the matching instant', () => {
    const d = normalizeDueDate('2026-01-15T12:34:56.000Z');
    assert.ok(d instanceof Date);
    assert.strictEqual(d.toISOString(), '2026-01-15T12:34:56.000Z');
  });

  test('passes a valid Date through, rejects an Invalid Date', () => {
    const valid = new Date('2026-03-01');
    assert.strictEqual(normalizeDueDate(valid), valid);
    assert.strictEqual(normalizeDueDate(new Date('garbage')), null);
  });

  test('makes a topic due today actionable at 00:30 Asia/Kolkata', () => {
    const modulePath = path.join(root, 'src', 'application', 'due-topics.ts');
    const script = [
      `const { normalizeDueDate, partitionDue } = require(${JSON.stringify(modulePath)});`,
      `const due = normalizeDueDate('2026-01-15');`,
      `const split = partitionDue([{ due }], new Date('2026-01-14T18:30:00Z'), (item) => item.due);`,
      `process.stdout.write(JSON.stringify({ iso: due.toISOString(), count: split.dueReviews.length, offset: due.getTimezoneOffset() }));`,
    ].join('\n');
    const child = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: root,
      env: { ...withoutCoverage(), TZ: 'Asia/Kolkata' },
      encoding: 'utf8',
      timeout: CLI_SPAWN_TIMEOUT_MS,
    });
    assert.ifError(child.error);
    assert.strictEqual(child.status, 0, child.stderr);
    const out = JSON.parse(child.stdout) as { iso: string; count: number; offset: number };
    assert.strictEqual(out.offset, -330, 'TZ=Asia/Kolkata was not honoured');
    assert.strictEqual(out.iso, '2026-01-14T18:30:00.000Z');
    assert.strictEqual(out.count, 1, 'a topic due today must be actionable at local midnight');
  });
});

describe('compareDue', () => {
  const early = new Date('2026-01-01');
  const late = new Date('2026-06-01');

  test('orders never-scheduled (null) ahead of any date', () => {
    assert.ok(compareDue(null, early) < 0);
    assert.ok(compareDue(early, null) > 0);
    assert.strictEqual(compareDue(null, null), 0);
  });

  test('orders by oldest date first', () => {
    assert.ok(compareDue(early, late) < 0);
    assert.ok(compareDue(late, early) > 0);
    assert.strictEqual(compareDue(early, new Date(early.getTime())), 0);
  });

  test('sorts a mixed list null-first then ascending', () => {
    const dates = [late, null, early];
    const sorted = dates.slice().sort(compareDue);
    assert.deepStrictEqual(sorted, [null, early, late]);
  });
});

describe('partitionDue', () => {
  const now = new Date('2026-05-01T00:00:00.000Z');
  const id = (x: { id: string }) => x.id;
  const mk = (idv: string, due: Date | null) => ({ id: idv, due });

  test('splits elapsed reviews from never-reviewed, dropping future-due', () => {
    const items = [
      mk('past', new Date('2026-04-01')),
      mk('new', null),
      mk('future', new Date('2026-12-01')),
      mk('today', now),
    ];
    const { dueReviews, neverReviewed } = partitionDue(items, now, (i) => i.due);
    assert.deepStrictEqual(dueReviews.map(id), ['past', 'today']);
    assert.deepStrictEqual(neverReviewed.map(id), ['new']);
  });

  test('preserves input order within each bucket', () => {
    const items = [
      mk('a', null),
      mk('b', new Date('2026-04-10')),
      mk('c', null),
      mk('d', new Date('2026-04-05')),
    ];
    const { dueReviews, neverReviewed } = partitionDue(items, now, (i) => i.due);
    assert.deepStrictEqual(neverReviewed.map(id), ['a', 'c']);
    assert.deepStrictEqual(dueReviews.map(id), ['b', 'd']);
  });

  test('a due date exactly equal to now counts as due', () => {
    const { dueReviews } = partitionDue([mk('x', now)], now, (i) => i.due);
    assert.deepStrictEqual(dueReviews.map(id), ['x']);
  });

  test('empty input yields empty buckets', () => {
    const { dueReviews, neverReviewed } = partitionDue([], now, (i: { due: Date | null }) => i.due);
    assert.deepStrictEqual(dueReviews, []);
    assert.deepStrictEqual(neverReviewed, []);
  });
});

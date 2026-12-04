/**
 * Invariant register status gate (WS4-009).
 *
 * `planning/invariants.md` used to mix shipped rules with Phase-2 clauses that
 * have no implementation. Only 24 of 49 IDs were cited anywhere under `test/`,
 * and the existing census checked only that a cited ID resolves — so an
 * unimplemented clause could sit in the register looking like coverage.
 *
 * The register now carries one status row per ID. This test makes the table a
 * gate rather than prose:
 *
 * - every defined ID has exactly one row, and every row maps to a definition;
 * - the status vocabulary is closed;
 * - `implemented` and `known-defect` rows name an existing owning file, and a
 *   test evidence file contains at least one real test case;
 * - `deferred` rows name a Phase-2 reason and are not cited by a test (a test
 *   for a deferred clause would be a contradiction);
 * - at least 35 IDs are enforced by a test file, so the table cannot be
 *   satisfied by pointing everything at source modules.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..');
const REGISTER = path.join(ROOT, 'planning', 'invariants.md');
const TEST_DIR = path.join(ROOT, 'test');

const DEFINITION = /^- \*\*(INV-\d{2})\*\* — /;
const STATUS_ROW = /^\| (INV-\d{2}) \| (implemented|known-defect|deferred) \| `([^`]+)` \| (.+) \|$/;
const STATUSES = new Set(['implemented', 'known-defect', 'deferred']);
const TEST_CASE = /\b(?:test|it)\s*\(/;

interface Row {
  id: string;
  status: string;
  evidence: string;
  note: string;
}

function readRegister(): { ids: string[]; rows: Row[] } {
  const text = fs.readFileSync(REGISTER, 'utf8');
  const ids: string[] = [];
  const rows: Row[] = [];
  for (const line of text.split(/\r?\n/)) {
    const definition = line.match(DEFINITION);
    if (definition?.[1]) ids.push(definition[1]);
    const row = line.match(STATUS_ROW);
    if (row?.[1] && row[2] && row[3] && row[4]) {
      rows.push({ id: row[1], status: row[2], evidence: row[3], note: row[4].trim() });
    }
  }
  return { ids, rows };
}

/** Every file under `test/`, recursively. */
function testFiles(dir = TEST_DIR): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...testFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) found.push(full);
  }
  return found.sort();
}

/** Files under `test/` that mention an ID, keyed by ID. */
function citations(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const file of testFiles()) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/\bINV-\d{2}\b/g)) {
      const id = match[0];
      const list = found.get(id) ?? [];
      list.push(path.relative(ROOT, file).split(path.sep).join('/'));
      found.set(id, list);
    }
  }
  return found;
}

const { ids, rows } = readRegister();

describe('invariant register status gate (WS4-009)', () => {
  test('every defined invariant has exactly one status row, and no row is orphaned', () => {
    assert.ok(ids.length > 0, 'the register defines no invariants');
    assert.strictEqual(new Set(ids).size, ids.length, 'the register defines a duplicate ID');
    assert.deepStrictEqual(
      rows.map((row) => row.id),
      ids,
      'the status table must list every ID once, in register order',
    );
  });

  test('the status vocabulary is closed', () => {
    for (const row of rows) {
      assert.ok(STATUSES.has(row.status), `${row.id} has unknown status ${row.status}`);
    }
  });

  test('implemented and known-defect clauses name an existing owner, and test owners assert', () => {
    let testBacked = 0;
    for (const row of rows) {
      if (row.status === 'deferred') continue;
      const full = path.join(ROOT, row.evidence);
      assert.ok(fs.existsSync(full), `${row.id} evidence does not exist: ${row.evidence}`);
      assert.ok(
        row.evidence.startsWith('test/') || row.evidence.startsWith('src/'),
        `${row.id} evidence must live under test/ or src/, got ${row.evidence}`,
      );
      if (row.evidence.startsWith('test/')) {
        testBacked += 1;
        assert.match(
          fs.readFileSync(full, 'utf8'),
          TEST_CASE,
          `${row.id} points at ${row.evidence}, which contains no test case`,
        );
      }
      assert.ok(row.note.length > 0, `${row.id} needs a note`);
    }
    assert.ok(testBacked >= 35, `only ${testBacked} invariants are test-backed; the register is drifting to prose`);
  });

  test('deferred clauses name a Phase-2 reason and are not cited by any test', () => {
    const cited = citations();
    for (const row of rows) {
      if (row.status !== 'deferred') continue;
      assert.strictEqual(row.evidence, '—', `${row.id} is deferred but names evidence: ${row.evidence}`);
      assert.match(row.note, /Phase 2|not implemented|no implementation/i, `${row.id} needs a deferral reason`);
      assert.strictEqual(
        cited.get(row.id),
        undefined,
        `${row.id} is deferred but cited in ${(cited.get(row.id) ?? []).join(', ')}`,
      );
    }
  });
});

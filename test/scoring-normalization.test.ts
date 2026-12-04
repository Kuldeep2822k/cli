/**
 * One score normalization, three call sites (WS4-008).
 *
 * The engine, the loader and the CLI progress average used to carry three
 * copies of clamp + 4-dp rounding. Each copy had its own tests, so a
 * divergence stayed green. These tests compare the call sites against each
 * other over the same inputs: a rounding or clamp change in one place now
 * fails here as well as at the owning unit test.
 */

import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeScore as engineNormalizeScore, computeTopicMastery } from '../src/engine/mastery';
import { normalizeScore, normalizeScoreOr, isScoreInput } from '../src/scoring';
import { loadTopics } from '../src/storage';
import { progressCommand } from '../src/cli/progress';
import { saveConfig } from '../src/cli/config';

const INPUTS: unknown[] = [
  -1,
  0,
  0.1,
  0.85432,
  1,
  1.5,
  '0.5',
  ' 0.85432 ',
  '2',
  'not-a-number',
  '',
  null,
  undefined,
  Number.NaN,
  Number.POSITIVE_INFINITY,
];

describe('score normalization has one implementation (WS4-008)', () => {
  test('the engine re-exports the leaf function, not a copy', () => {
    assert.strictEqual(engineNormalizeScore, normalizeScore);
  });

  test('the engine and the shared helper agree on every input class', () => {
    for (const raw of INPUTS) {
      assert.strictEqual(
        engineNormalizeScore(raw),
        normalizeScore(raw),
        `normalizeScore disagreed for ${String(raw)}`,
      );
    }
    assert.deepStrictEqual(
      INPUTS.map((raw) => normalizeScore(raw)),
      [0, 0, 0.1, 0.8543, 1, 1, 0.5, 0.8543, 1, 0, 0, 0, 0, 0, 0],
    );
  });

  test('the fallback wrapper preserves an unclamped default only for unreadable input', () => {
    for (const raw of INPUTS) {
      const expected = isScoreInput(raw) ? normalizeScore(raw) : 0.42;
      assert.strictEqual(normalizeScoreOr(raw, 0.42), expected, `fallback disagreed for ${String(raw)}`);
    }
  });

  test('computeTopicMastery rounds through the shared implementation', () => {
    // (0.1111 + 0.2222 + 0.3333 + 2 * 0.4444) / 5 = 0.31108 -> 0.3111
    const mastery = computeTopicMastery(0.1111, 0.2222, 0.3333, 0.4444);
    assert.strictEqual(mastery, 0.3111);
    assert.strictEqual(engineNormalizeScore(mastery), mastery);
  });
});

describe('the loader stores the same normalized score (WS4-008)', () => {
  let tmpDir: string;
  let prevConfigDir: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-scoring-'));
    prevConfigDir = process.env.PALEE_CONFIG_DIR;
    process.env.PALEE_CONFIG_DIR = path.join(tmpDir, '.config');
    fs.mkdirSync(process.env.PALEE_CONFIG_DIR, { recursive: true });
  });

  afterEach(() => {
    process.exitCode = 0;
    if (prevConfigDir !== undefined) process.env.PALEE_CONFIG_DIR = prevConfigDir;
    else delete process.env.PALEE_CONFIG_DIR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeTopic(name: string, id: string, mastery: string): void {
    fs.writeFileSync(
      path.join(tmpDir, name),
      `---\npalee_schema: 1\npalee_id: ${id}\ntitle: ${id}\ndifficulty: beginner\ntopic_mastery: ${mastery}\ndepends_on: []\n---\n# ${id}\n`,
      'utf8',
    );
  }

  test('valid, out-of-range and unreadable stored values normalize exactly as the engine says', () => {
    writeTopic('a.md', 'T-a', '0.85432');
    writeTopic('b.md', 'T-b', '2');
    writeTopic('c.md', 'T-c', '-1');
    writeTopic('d.md', 'T-d', 'not-a-number');

    const loaded = new Map(loadTopics(tmpDir).map((t) => [t.palee_id, t.topic_mastery]));
    assert.strictEqual(loaded.get('T-a'), normalizeScore('0.85432'));
    assert.strictEqual(loaded.get('T-b'), 1);
    assert.strictEqual(loaded.get('T-c'), 0);
    assert.strictEqual(loaded.get('T-d'), 0, 'an unreadable value takes the loader default');
  });

  test('progress reports the same average the engine would round', async () => {
    writeTopic('a.md', 'T-a', '0.1');
    writeTopic('b.md', 'T-b', '0.2');
    writeTopic('c.md', 'T-c', '0.2');
    saveConfig({ vaultPath: tmpDir });

    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(' '));
    };
    try {
      await progressCommand({ json: true });
    } finally {
      console.log = originalLog;
    }

    const raw = logs[logs.length - 1];
    assert.ok(raw, 'progress --json must emit one document');
    const data = JSON.parse(raw) as { global_mastery: number };
    const expected = normalizeScore((0.1 + 0.2 + 0.2) / 3);
    assert.strictEqual(data.global_mastery, expected);
    assert.strictEqual(data.global_mastery, 0.1667);
  });
});

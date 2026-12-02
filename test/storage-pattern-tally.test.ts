import { test, describe } from 'node:test';
import assert from 'node:assert';
// Namespace import rather than a named one: `tallyPatterns` is the symbol under test,
// and a namespace lookup fails as an assertion in this file instead of taking the whole
// module down at import time.
import * as patternMatcher from '../src/storage/pattern-matcher';

/**
 * #312 — `matchesPattern` OR-folds its patterns, so a caller could only ever print one
 * aggregate number and a pattern that names no file in scope was indistinguishable from
 * a filter that worked on an empty inbox. `tallyPatterns` keeps the accounting per
 * pattern, over the same dialect `matchesPattern` applies.
 */
describe('Per-pattern match tally (#312)', () => {
  const scope = ['MODULES/01-lesson.md', 'MODULES/01/runbook-template.md', 'drafts/01-draft.md'];

  test('every supplied pattern gets an entry, including the ones that matched nothing', () => {
    const tallies = patternMatcher.tallyPatterns(scope, '*draft*, a/*.md');
    assert.deepStrictEqual(tallies, [
      { pattern: '*draft*', matches: 1 },
      { pattern: 'a/*.md', matches: 0 },
    ]);
  });

  test('entries come back in the order supplied, deduplicated, with blanks dropped', () => {
    const tallies = patternMatcher.tallyPatterns(scope, '*lesson*, , *lesson*,');
    assert.deepStrictEqual(tallies.map((t) => t.pattern), ['*lesson*']);
    assert.strictEqual(patternMatcher.tallyPatterns(scope, '').length, 0);
    assert.strictEqual(patternMatcher.tallyPatterns([], '*').length, 1);
    const [emptyScopeTally] = patternMatcher.tallyPatterns([], '*');
    assert.ok(emptyScopeTally !== undefined);
    assert.strictEqual(emptyScopeTally.matches, 0, 'an empty scope makes every pattern dead');
  });

  test('backslash separators and a leading ./ normalise to the same entry the matcher uses', () => {
    assert.deepStrictEqual(
      patternMatcher.tallyPatterns(scope, '.\\MODULES\\*, ./MODULES/**').map((t) => t.pattern),
      ['MODULES/*', 'MODULES/**']
    );
  });

  test('the tally is the same dialect matchesPattern OR-folds', () => {
    for (const pattern of ['*draft*', 'MODULES/**', 'a/*.md', '*TEMPLATE*', 'notes', '01-*']) {
      const [tally] = patternMatcher.tallyPatterns(scope, pattern);
      assert.ok(tally !== undefined);
      assert.strictEqual(
        tally.matches > 0,
        scope.some((p) => patternMatcher.matchesPattern(p, pattern)),
        `pattern ${pattern} must be judged live by exactly the rule matchesPattern applies`
      );
    }
  });

  // #659 — the tally and the filter have to agree about a filename whose leading
  // whitespace is significant. `--exclude '?note.md'` selected the note but reported
  // zero exclusions, because the glob fast path trimmed the filename before comparing.
  test('a padded filename tallies the way matchesPattern filters it (#659)', () => {
    const paddedScope = [' note.md', 'notes/ note.md', 'clean.md'];
    assert.deepStrictEqual(patternMatcher.tallyPatterns(paddedScope, '?note.md, *clean*'), [
      { pattern: '?note.md', matches: 2 },
      { pattern: '*clean*', matches: 1 },
    ]);
    for (const path of paddedScope) {
      assert.strictEqual(
        patternMatcher.matchesPattern(path, '?note.md'),
        path.endsWith(' note.md'),
        `the tally and the filter must agree about ${JSON.stringify(path)}`
      );
    }
  });

  test('an array input keeps its commas, as matchesPattern does', () => {
    const tallies = patternMatcher.tallyPatterns(scope, ['*draft*,*lesson*']);
    assert.strictEqual(tallies.length, 1, 'one entry, not two');
    const [singleTally] = tallies;
    assert.ok(singleTally !== undefined);
    assert.strictEqual(singleTally.matches, 0, 'and the comma is literal inside an array entry');
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { normalizeTopicOption } from '../src/cli/topic-query';

/**
 * #548 A20: `progress`, `session`, `review` and `assess` each decided what an
 * empty `--topic ""` meant. `review`/`assess` passed it straight to
 * `resolveTopicQuery`, where `includes('')` matches every topic, so a
 * single-topic vault silently reviewed the one topic it had and a multi-topic
 * vault reported ambiguity. One rule now, owned here.
 */
describe('normalizeTopicOption (#548 A20)', () => {
  it('treats an unpassed flag as no query', () => {
    assert.strictEqual(normalizeTopicOption(undefined), undefined);
  });

  it('treats an empty or whitespace-only value as no query', () => {
    for (const value of ['', ' ', '   ', '\t', '\n']) {
      assert.strictEqual(normalizeTopicOption(value), undefined, JSON.stringify(value));
    }
  });

  it('trims a real query instead of rewriting it', () => {
    assert.strictEqual(normalizeTopicOption('T-math'), 'T-math');
    assert.strictEqual(normalizeTopicOption('  T-math  '), 'T-math');
    assert.strictEqual(normalizeTopicOption('linear algebra'), 'linear algebra');
  });
});

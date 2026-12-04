/**
 * #565 P3-18 / overnight WS1 — contributor guidance must stay discoverable,
 * bounded and mechanically true.
 *
 * AGENTS.md is a router, not a handbook: it must stay under the 10,000-character
 * context cap and every path, ADR, invariant and npm script it names must exist.
 * The old checks pinned the legacy frontmatter block and a literal heading, which
 * let the file grow past the cap while the test stayed green.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const AGENTS_FILE = path.join(root, 'AGENTS.md');
const CONTRIBUTING_FILE = path.join(root, 'CONTRIBUTING.md');
const README_FILE = path.join(root, 'README.md');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
  engines: { node: string };
};

const AGENTS_MAX_CHARS = 10_000;

function read(file: string): string {
  return fs.readFileSync(file, 'utf8');
}

function npmRunNames(text: string): string[] {
  return [...text.matchAll(/npm run ([^\s`|;&"'()]+)/g)].map((match) => {
    const name = match[1];
    assert.ok(name !== undefined);
    return name;
  });
}

function markdownLinks(text: string): string[] {
  return [...text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)]
    .map((match) => match[1])
    .filter((target): target is string => target !== undefined)
    .filter((target) => !/^(?:https?:|mailto:|#)/.test(target));
}

function backtickedRepoPaths(text: string): string[] {
  const prefixes = ['docs/', 'planning/', 'architecture/', 'src/', 'bin/', 'scripts/', 'test/'];
  return [...text.matchAll(/`([^`\s]+)`/g)]
    .map((match) => match[1])
    .filter((target): target is string => target !== undefined)
    .filter((target) => prefixes.some((prefix) => target.startsWith(prefix)))
    .map((target) => target.replace(/[),.;:]+$/, ''));
}

function repoPathExists(target: string, allowPrefix: boolean): boolean {
  const cleaned = target.replace(/#.*$/, '').replace(/\/$/, '');
  const absolute = path.join(root, cleaned);
  if (fs.existsSync(absolute)) return true;
  if (fs.existsSync(`${absolute}.md`)) return true;
  if (!allowPrefix) return false;
  const dir = path.dirname(absolute);
  const base = path.basename(absolute);
  return fs.existsSync(dir) && fs.readdirSync(dir).some((entry) => entry.startsWith(`${base}-`));
}

function referencedIds(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].map((match) => match[1]).filter((id): id is string => id !== undefined);
}

/**
 * Expands every `INV-nn` reference, including ranges such as `INV-12…19` and
 * `INV-01…INV-49`, so an interior member cannot disappear from the register
 * while the test still sees only the range endpoints.
 */
function invariantIds(text: string): string[] {
  const ids = new Set<string>();
  for (const match of text.matchAll(/\bINV-(\d{2})(?:\s*…\s*(?:INV-)?(\d{2}))?/g)) {
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);
    for (let value = start; value <= end; value += 1) {
      ids.add(String(value).padStart(2, '0'));
    }
  }
  return [...ids];
}

describe('contributor guidance is discoverable and mechanically true', () => {
  it('keeps AGENTS.md a bounded router, not a handbook', () => {
    assert.ok(fs.existsSync(AGENTS_FILE), 'AGENTS.md is missing');
    const text = read(AGENTS_FILE);
    assert.ok(
      text.length <= AGENTS_MAX_CHARS,
      `AGENTS.md is ${text.length} characters; the context cap is ${AGENTS_MAX_CHARS}`,
    );
    assert.match(text, /^# palee — agent router/m);
    assert.match(text, /## Commands/);
    assert.match(text, /## Docs map/);
    assert.match(text, /## Trust boundaries/);
    assert.match(text, /## Maintaining this file/);
    assert.ok(!fs.readdirSync(root).includes('agent.md'), 'the old agent.md filename still exists');
  });

  it('keeps every repo path named by AGENTS.md resolvable', () => {
    const text = read(AGENTS_FILE);
    const missingLinks = markdownLinks(text).filter((target) => !repoPathExists(target, false));
    const missingShorthand = backtickedRepoPaths(text).filter((target) => !repoPathExists(target, true));
    const missing = [...new Set([...missingLinks, ...missingShorthand])];
    assert.deepStrictEqual(missing, [], `AGENTS.md names missing paths: ${missing.join(', ')}`);
  });

  it('does not let prefix matching hide a broken Markdown link', () => {
    // `docs/03-2` is a valid shorthand for `docs/03-2-*.md`; `test/docs` is not
    // a valid link even though `test/docs-agent-instructions.test.ts` exists.
    assert.strictEqual(repoPathExists('docs/03-2', true), true);
    assert.strictEqual(repoPathExists('test/docs', false), false);
  });

  it('keeps every referenced ADR on disk', () => {
    const ids = referencedIds(read(AGENTS_FILE), /\bADR-(\d{4})\b/g);
    const adrFiles = fs.readdirSync(path.join(root, 'docs/adr'));
    const missing = [...new Set(ids)].filter((id) => !adrFiles.some((file) => file.startsWith(`${id}-`)));
    assert.deepStrictEqual(missing, [], `AGENTS.md cites missing ADRs: ${missing.join(', ')}`);
  });

  it('keeps every referenced invariant in the register', () => {
    const ids = invariantIds(read(AGENTS_FILE));
    const register = read(path.join(root, 'planning/invariants.md'));
    const missing = [...new Set(ids)].filter((id) => !register.includes(`INV-${id}`));
    assert.deepStrictEqual(missing, [], `AGENTS.md cites missing invariants: ${missing.join(', ')}`);
  });

  it('keeps the contributor workflow in CONTRIBUTING.md', () => {
    assert.ok(fs.existsSync(CONTRIBUTING_FILE), 'CONTRIBUTING.md is missing');
    const text = read(CONTRIBUTING_FILE);
    assert.match(text, /^# Contributing/m);
    assert.match(text, /## Clone to green/);
    assert.match(text, /npm ci/);
    assert.match(text, /npm run check/);
    assert.match(text, /npm test/);
    assert.ok(text.includes(pkg.engines.node), `CONTRIBUTING.md no longer states ${pkg.engines.node}`);
  });

  it('links to the canonical guidance without duplicating the full workflow', () => {
    const readme = read(README_FILE);
    assert.match(readme, /\[CONTRIBUTING\.md\]\(CONTRIBUTING\.md\)/);
    assert.match(readme, /\[AGENTS\.md\]\(AGENTS\.md\)/);
    assert.doesNotMatch(readme, /git clone https:\/\/github\.com\/Kuldeep2822k\/cli\.git/);
  });

  it('keeps every documented npm script defined by package.json', () => {
    const named = [...npmRunNames(read(CONTRIBUTING_FILE)), ...npmRunNames(read(AGENTS_FILE))];
    assert.ok(named.length >= 3, `the docs name too few scripts (${named.length})`);
    const missing = [...new Set(named)].filter((name) => !Object.hasOwn(pkg.scripts, name));
    assert.deepStrictEqual(missing, [], `missing package.json scripts: ${missing.join(', ')}`);
  });
});

import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawnSync } from 'child_process';
import { CLI_SPAWN_TIMEOUT_MS } from './cli-spawn-env';
import { loadTopics } from '../src/storage/loader';
import type { LoadedTopic } from '../src/storage/loader';
import { FileCache } from '../src/storage/cache';
import { reviewCommand } from '../src/cli/review';

/**
 * Pins the PR5 read-path slice: one stat per note in a full load, the cache
 * never re-stat'ing a file whose stat the loader already took (WS6-002), and
 * single-topic commands reading only the note they resolved (WS6-006).
 *
 * The `yaml` laziness (WS6-004) cannot be observed in-process — this suite
 * itself imports the parser — so it is pinned by a child process below.
 */

/** Canonical vault root in a fresh temp dir (walkVault realpaths its root). */
function makeVault(files: Record<string, string>): string {
  const vault = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palee-pr5-')));
  for (const [name, body] of Object.entries(files)) {
    const target = path.join(vault, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body, 'utf8');
  }
  return vault;
}

function note(id: string, title = id): string {
  return [
    '---',
    'palee_schema: 1',
    `palee_id: ${id}`,
    `title: ${title}`,
    'depends_on: []',
    'topic_mastery: 0',
    'ease_factor: 2.5',
    'interval_days: 1',
    'repetition: 0',
    'lapses: 0',
    '---',
    '',
    `# ${title}`,
    '',
  ].join('\n');
}

/** Counts `fs.statSync` calls made for paths under the vault while `body` runs. */
function countVaultStats(vaultPath: string, body: () => void): number {
  const holder = fs as unknown as Record<string, unknown>;
  const original = fs.statSync;
  let stats = 0;
  holder.statSync = ((target: unknown, ...rest: unknown[]): unknown => {
    if (typeof target === 'string' && target.startsWith(vaultPath + path.sep)) {
      stats += 1;
    }
    return (original as unknown as (...args: unknown[]) => unknown).call(fs, target, ...rest);
  }) as typeof fs.statSync;
  try {
    body();
  } finally {
    holder.statSync = original;
  }
  return stats;
}

describe('full load stats each note once (WS6-002)', () => {
  let vault: string;

  beforeEach(() => {
    vault = makeVault({
      'a.md': note('T-a'),
      'b.md': note('T-b'),
      'plain.md': '# No frontmatter\n',
    });
  });

  afterEach(() => {
    fs.rmSync(vault, { recursive: true, force: true });
  });

  test('loadTopics issues one statSync per file, not one for the guard plus one for the cache', () => {
    // The regression this pins: `loadTopics` stat'ed for the read-cap guard and
    // `FileCache.set` stat'ed the same path again microseconds later, on a file
    // the process was about to exit out of. Three files, three stats — four or
    // six means the second stat is back. `walkVault` cannot inflate the count:
    // it uses `lstatSync`, which this probe does not touch.
    let topics = 0;
    const stats = countVaultStats(vault, () => {
      topics = loadTopics(vault, { cache: new FileCache<LoadedTopic>() }).length;
    });
    assert.strictEqual(topics, 2, 'both topic notes must load');
    assert.strictEqual(stats, 3, `expected one stat per file (3), measured ${stats}`);
  });

  test('a pre-measured set() does not stat the file again, and still serves a hit', () => {
    const file = path.join(vault, 'a.md');
    const cache = new FileCache<{ id: string }>();
    const holder = fs as unknown as Record<string, unknown>;
    const originalStat = fs.statSync;
    let stats = 0;
    holder.statSync = ((...args: unknown[]): unknown => {
      stats += 1;
      return (originalStat as unknown as (...a: unknown[]) => unknown).apply(fs, args);
    }) as typeof fs.statSync;
    try {
      const measured = fs.statSync(file);
      const before = stats;
      cache.set(file, { id: 'T-a' }, undefined, { mtimeMs: measured.mtimeMs, size: measured.size });
      assert.strictEqual(stats, before, 'the caller-supplied snapshot must replace the stat');
      // `get` still validates against the disk, so the entry is usable.
      const pinned = Math.floor((Date.now() - 10000) / 1000);
      fs.utimesSync(file, pinned, pinned);
      assert.deepStrictEqual(cache.get(file), { id: 'T-a' });
    } finally {
      holder.statSync = originalStat;
    }
  });
});

describe('yaml loads lazily (WS6-004)', () => {
  test('importing the storage barrel loads no yaml; the first parse does', () => {
    const storage = path.resolve('dist', 'src', 'storage');
    const script = `
      const yamlModules = () => Object.keys(require.cache)
        .filter((p) => p.replace(/\\\\/g, '/').includes('/node_modules/yaml/')).length;
      const storage = require(${JSON.stringify(storage)});
      const before = yamlModules();
      const parsed = storage.parseFrontmatter('---\\npalee_id: T-lazy\\ntitle: Lazy\\n---\\nbody');
      console.log(JSON.stringify({
        before,
        after: yamlModules(),
        title: parsed.frontmatter && parsed.frontmatter.title,
      }));
    `;
    const run = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: CLI_SPAWN_TIMEOUT_MS });
    assert.strictEqual(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout.trim()) as { before: number; after: number; title: string };
    assert.strictEqual(result.before, 0, `the storage barrel must not import yaml (${result.before} modules)`);
    assert.ok(result.after > 0, 'the first parse must load yaml');
    assert.strictEqual(result.title, 'Lazy', 'the lazily loaded parser must still parse');
  });
});

describe('single-topic commands read only the resolved note (WS6-006)', () => {
  let tmpDir: string;
  let vault: string;
  let prevConfigDir: string | undefined;
  let prevExitCode: typeof process.exitCode;

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palee-pr5-cli-')));
    vault = path.join(tmpDir, 'vault');
    fs.mkdirSync(vault, { recursive: true });
    for (const name of ['a.md', 'b.md', 'c.md']) {
      fs.writeFileSync(path.join(vault, name), note(`T-${name[0]}`, `Topic ${name[0]}`), 'utf8');
    }
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({ vaultPath: vault }), 'utf8');
    prevConfigDir = process.env.PALEE_CONFIG_DIR;
    prevExitCode = process.exitCode;
    process.env.PALEE_CONFIG_DIR = tmpDir;
    process.exitCode = 0;
  });

  afterEach(() => {
    if (prevConfigDir !== undefined) process.env.PALEE_CONFIG_DIR = prevConfigDir;
    else delete process.env.PALEE_CONFIG_DIR;
    process.exitCode = prevExitCode;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('review reads one body — the resolved note’s', async () => {
    const target = path.join(vault, 'b.md');
    const holder = fs as unknown as Record<string, unknown>;
    const original = fs.readFileSync;
    const read: string[] = [];
    holder.readFileSync = ((filePath: unknown, ...rest: unknown[]): unknown => {
      if (typeof filePath === 'string' && filePath.startsWith(vault + path.sep)) {
        read.push(path.basename(filePath));
        if (filePath !== target) throw new Error(`unexpected body read on ${filePath}`);
      }
      return (original as unknown as (...args: unknown[]) => unknown).apply(fs, [filePath, ...rest]);
    }) as typeof fs.readFileSync;
    const log = console.log;
    const err = console.error;
    const lines: string[] = [];
    console.log = (...a: unknown[]): void => {
      lines.push(a.map(String).join(' '));
    };
    console.error = (...a: unknown[]): void => {
      lines.push(a.map(String).join(' '));
    };
    try {
      await reviewCommand('T-b', '5');
    } finally {
      holder.readFileSync = original;
      console.log = log;
      console.error = err;
    }
    assert.strictEqual(process.exitCode ?? 0, 0, lines.join('\n'));
    assert.match(lines.join('\n'), /Review recorded for Topic b/, 'the resolved topic must be written');
    assert.ok(read.length > 0 && read.every((name) => name === 'b.md'), `only b.md may be read; got ${read.join(',')}`);
  });
});

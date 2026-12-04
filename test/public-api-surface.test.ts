/**
 * Public API surface contract (WS4-006).
 *
 * The package used to ship every `dist/src/**` path as an importable module and
 * a 125-symbol root barrel with no API report. These tests make the surface
 * intentional:
 *
 * - `package.json` has an exports map: one documented root, `./package.json`,
 *   and wildcard patterns that keep every existing deep import resolving —
 *   with or without the `.js` extension, because the package predates the map.
 * - The root barrel is a checked-in golden list. Adding or removing a root
 *   export without updating `test/fixtures/public-api.golden.json` fails here,
 *   which is the API report a semver consumer can diff.
 * - `src/` and `test/` are not exposed; only `dist/**` and the manifest are.
 *
 * The resolution half runs against the real built package through a symlinked
 * `node_modules`, so it exercises Node's exports resolver rather than
 * re-implementing it. `npm test` builds `dist/` in its pretest hook; an
 * isolated run needs `npm run build` first.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as api from '../src/index';

const ROOT = path.resolve(__dirname, '..');
const GOLDEN = path.join(ROOT, 'test', 'fixtures', 'public-api.golden.json');

interface Manifest {
  name: string;
  main: string;
  types: string;
  exports: Record<string, string | { types: string; require: string; default: string }>;
}

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as Manifest;

describe('package exports map (WS4-006)', () => {
  test('the root is documented and the legacy main/types entry points still agree', () => {
    const root = manifest.exports['.'];
    assert.ok(root && typeof root === 'object', 'exports["."] must exist');
    assert.strictEqual(root.types, './dist/src/index.d.ts');
    assert.strictEqual(root.require, './dist/src/index.js');
    assert.strictEqual(root.default, './dist/src/index.js');
    assert.strictEqual(manifest.main, 'dist/src/index.js', 'legacy main still points at the same file');
    assert.strictEqual(manifest.types, 'dist/src/index.d.ts', 'legacy types still point at the same file');
  });

  test('deep-import wildcards still cover dist/**, and the manifest is importable', () => {
    assert.strictEqual(manifest.exports['./package.json'], './package.json');
    assert.strictEqual(manifest.exports['./dist/*.js'], './dist/*.js');
    assert.strictEqual(manifest.exports['./dist/*.d.ts'], './dist/*.d.ts');
    assert.strictEqual(manifest.exports['./dist/*.json'], './dist/*.json');
    assert.strictEqual(
      manifest.exports['./dist/*'],
      './dist/*.js',
      'the extensionless wildcard keeps pre-exports deep imports resolving',
    );
  });

  test('every root export is in the checked-in API report', () => {
    const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as { exports: string[] };
    const actual = Object.keys(api).sort();
    assert.ok(golden.exports.length > 100, 'the golden list must be the full root surface');
    assert.deepStrictEqual(
      actual,
      golden.exports,
      'the root API changed: update test/fixtures/public-api.golden.json deliberately, and treat a removal as breaking',
    );
    assert.strictEqual(
      new Set(golden.exports).size,
      golden.exports.length,
      'the golden list must not contain duplicates',
    );
  });

  test('the built package resolves the root, deep imports with and without .js, and package.json', () => {
    const built = path.join(ROOT, 'dist', 'src', 'index.js');
    assert.ok(fs.existsSync(built), 'dist/ must be built first (npm run build)');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-exports-'));
    const scope = path.join(tmp, 'node_modules', '@kuldeep2822k');
    const link = path.join(scope, 'palee');
    fs.mkdirSync(scope, { recursive: true });
    fs.symlinkSync(ROOT, link, process.platform === 'win32' ? 'junction' : 'dir');
    const req = createRequire(path.join(tmp, 'probe.cjs'));
    try {
      const root = req(manifest.name) as Record<string, unknown>;
      assert.strictEqual(typeof root.version, 'string', 'the root import loads the library');

      const withExtension = req(`${manifest.name}/dist/src/engine/mastery.js`) as Record<string, unknown>;
      assert.strictEqual(typeof withExtension.normalizeScore, 'function');

      const withoutExtension = req(`${manifest.name}/dist/src/engine/mastery`) as Record<string, unknown>;
      assert.strictEqual(
        withoutExtension,
        withExtension,
        'an extensionless deep import must resolve to the same module as the .js spelling',
      );

      const cliModule = req(`${manifest.name}/dist/src/cli/config.js`) as Record<string, unknown>;
      assert.strictEqual(typeof cliModule.loadConfig, 'function', 'CLI modules stay importable for v1.x consumers');

      const directoryRoot = req(`${manifest.name}/dist/src`) as Record<string, unknown>;
      assert.strictEqual(
        directoryRoot.version,
        root.version,
        'the pre-exports directory entrypoint must still resolve to dist/src/index.js',
      );

      for (const directory of ['engine', 'storage', 'ai', 'validation']) {
        const barrel = req(`${manifest.name}/dist/src/${directory}`) as Record<string, unknown>;
        assert.ok(
          Object.keys(barrel).length > 0,
          `${directory} directory deep imports must resolve to its barrel`,
        );
      }

      const pkg = req(`${manifest.name}/package.json`) as Manifest;
      assert.strictEqual(pkg.name, manifest.name);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('the exports map does not expose src/ or test/ through the package name', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-exports-closed-'));
    const scope = path.join(tmp, 'node_modules', '@kuldeep2822k');
    fs.mkdirSync(scope, { recursive: true });
    fs.symlinkSync(ROOT, path.join(scope, 'palee'), process.platform === 'win32' ? 'junction' : 'dir');
    const req = createRequire(path.join(tmp, 'probe.cjs'));
    try {
      for (const subpath of ['src/index.ts', 'test/cli-json-output.test.ts', 'dist/../src/index.js']) {
        assert.throws(
          () => req(`${manifest.name}/${subpath}`),
          (err: NodeJS.ErrnoException) =>
            err.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' || err.code === 'ERR_INVALID_MODULE_SPECIFIER',
          `${subpath} must not resolve through the package name`,
        );
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

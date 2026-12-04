import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { walkVault, ensureVaultDirectory } from '../src/storage/vault-walker';
import { NodeError } from '../src/types';

describe('Vault Walker', () => {
  let testVaultPath: string;

  before(() => {
    // Create temporary test vault
    testVaultPath = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-test-vault-'));

    // Create directory structure
    fs.mkdirSync(path.join(testVaultPath, 'notes'));
    fs.mkdirSync(path.join(testVaultPath, '.obsidian'));
    fs.mkdirSync(path.join(testVaultPath, '.trash'));
    fs.mkdirSync(path.join(testVaultPath, '.git'));
    fs.mkdirSync(path.join(testVaultPath, 'node_modules'));
    fs.mkdirSync(path.join(testVaultPath, '.hidden'));

    // Create test files
    fs.writeFileSync(path.join(testVaultPath, 'root.md'), '# Root note');
    fs.writeFileSync(path.join(testVaultPath, 'notes', 'note1.md'), '# Note 1');
    fs.writeFileSync(path.join(testVaultPath, 'notes', 'note2.md'), '# Note 2');
    fs.writeFileSync(path.join(testVaultPath, '.obsidian', 'workspace.md'), 'excluded');
    fs.writeFileSync(path.join(testVaultPath, '.trash', 'deleted.md'), 'excluded');
    fs.writeFileSync(path.join(testVaultPath, '.git', 'commit.md'), 'excluded');
    fs.writeFileSync(path.join(testVaultPath, 'node_modules', 'module.md'), 'excluded');
    fs.writeFileSync(path.join(testVaultPath, '.hidden', 'secret.md'), 'excluded');
    fs.writeFileSync(path.join(testVaultPath, 'notes', 'readme.txt'), 'not markdown');
  });

  after(() => {
    // Cleanup
    fs.rmSync(testVaultPath, { recursive: true, force: true });
  });

  test('collects only markdown files', () => {
    const files = walkVault(testVaultPath);
    const basenames = files.map(f => path.basename(f)).sort();

    assert.deepStrictEqual(basenames, ['note1.md', 'note2.md', 'root.md']);
  });

  test('collects a note whose extension is not lowercase', () => {
    // `isResolvableNotePath` folds case, so `[[setup]]` resolved a `Setup.MD`
    // this walker had never listed: the note was invisible to `loadTopics` yet a
    // valid chain target, and adopting it minted a `palee_id` for a path no other
    // command could see. The two folds have to agree on what a note is.
    const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-walker-case-'));
    try {
      fs.writeFileSync(path.join(vault, 'Setup.MD'), '# Setup\n');
      fs.writeFileSync(path.join(vault, 'plain.md'), '# Plain\n');
      fs.writeFileSync(path.join(vault, 'asset.TXT'), 'not markdown');
      const names = walkVault(vault).map((f) => path.basename(f)).sort();
      assert.deepStrictEqual(names, ['Setup.MD', 'plain.md']);
    } finally {
      fs.rmSync(vault, { recursive: true, force: true });
    }
  });

  test('excludes .obsidian directory', () => {
    const files = walkVault(testVaultPath);
    const hasObsidian = files.some(f => f.includes('.obsidian'));
    assert.strictEqual(hasObsidian, false);
  });

  test('excludes .trash directory', () => {
    const files = walkVault(testVaultPath);
    const hasTrash = files.some(f => f.includes('.trash'));
    assert.strictEqual(hasTrash, false);
  });

  test('excludes .git directory', () => {
    const files = walkVault(testVaultPath);
    const hasGit = files.some(f => f.includes('.git'));
    assert.strictEqual(hasGit, false);
  });

  test('excludes node_modules directory', () => {
    const files = walkVault(testVaultPath);
    const hasNodeModules = files.some(f => f.includes('node_modules'));
    assert.strictEqual(hasNodeModules, false);
  });

  test('excludes dot-directories', () => {
    const files = walkVault(testVaultPath);
    const hasHidden = files.some(f => f.includes('.hidden'));
    assert.strictEqual(hasHidden, false);
  });

  test('excludes non-markdown files', () => {
    const files = walkVault(testVaultPath);
    const hasTxt = files.some(f => f.endsWith('.txt'));
    assert.strictEqual(hasTxt, false);
  });

  test('skips symlinks by default', () => {
    const symlinkPath = path.join(testVaultPath, 'symlink-dir');
    const targetPath = path.join(testVaultPath, 'notes');

    try {
      fs.symlinkSync(targetPath, symlinkPath, 'junction');
      const files = walkVault(testVaultPath);
      const hasSymlink = files.some(f => f.includes('symlink-dir'));
      assert.strictEqual(hasSymlink, false);
    } catch (e: unknown) {
      const err = e as NodeError;
      // Symlink creation might fail without permissions - skip test
      if (err.code !== 'EPERM') throw err;
    }
  });

  test('returns absolute paths', () => {
    const files = walkVault(testVaultPath);
    files.forEach(file => {
      assert.ok(path.isAbsolute(file));
    });
  });

  test('throws error when root vault path does not exist', () => {
    const nonExistent = path.join(testVaultPath, 'does-not-exist');
    assert.throws(() => {
      walkVault(nonExistent);
    }, /Vault path does not exist/);
  });

  test('throws error when root vault path is a file', () => {
    const filePath = path.join(testVaultPath, 'root.md');
    assert.throws(() => {
      walkVault(filePath);
    }, /Vault path is not a directory/);
  });

  test('excludes custom directories specified in excludeDirs option', () => {
    const customDir = path.join(testVaultPath, '_templates');
    fs.mkdirSync(customDir, { recursive: true });
    fs.writeFileSync(path.join(customDir, 'template.md'), '# Template');

    const defaultWalk = walkVault(testVaultPath);
    assert.ok(defaultWalk.some(f => f.includes('template.md')));

    const filteredWalk = walkVault(testVaultPath, { excludeDirs: ['_templates'] });
    assert.strictEqual(filteredWalk.some(f => f.includes('template.md')), false);
  });

  test('ensureVaultDirectory creates directory structure safely within vault', () => {
    const createdDir = ensureVaultDirectory(testVaultPath, 'nested/sub/topic.md');
    assert.ok(fs.existsSync(createdDir));
    const realVault = fs.realpathSync(testVaultPath);
    assert.ok(createdDir.startsWith(realVault));
  });

  test('ensureVaultDirectory refuses a path that escapes the vault boundary', () => {
    assert.throws(() => {
      ensureVaultDirectory(testVaultPath, '../outside/topic.md');
    }, /refusing to write outside the vault.*outside/);
  });

  test('walkVault handles directories with leading double dots legitimately named ..custom', () => {
    const customDotDir = path.join(testVaultPath, '..custom_notes');
    fs.mkdirSync(customDotDir, { recursive: true });
    fs.writeFileSync(path.join(customDotDir, 'note.md'), '# Note');

    const files = walkVault(testVaultPath);
    assert.ok(Array.isArray(files));
  });

  test('excludes symlinked files whose real target lies outside the vault', () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-outside-'));
    try {
      const outsideFile = path.join(outsideDir, 'outside.md');
      fs.writeFileSync(outsideFile, '# Outside note');
      const symlinkFile = path.join(testVaultPath, 'outside-link.md');
      try {
        fs.symlinkSync(outsideFile, symlinkFile);
        const files = walkVault(testVaultPath, { followSymlinks: true });
        assert.strictEqual(files.includes(symlinkFile), false);
      } catch (e: unknown) {
        const err = e as NodeError;
        if (err.code !== 'EPERM') throw err;
      } finally {
        if (fs.existsSync(symlinkFile)) fs.unlinkSync(symlinkFile);
      }
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test('includes symlinked files whose real target is inside the vault', () => {
    const realFile = path.join(testVaultPath, 'symlink-target.md');
    const symlinkFile = path.join(testVaultPath, 'symlink-inside.md');
    fs.writeFileSync(realFile, '# Symlink target');
    try {
      fs.symlinkSync(realFile, symlinkFile);
      const files = walkVault(testVaultPath, { followSymlinks: true });
      const hasSymlink = files.some(f => f.includes('symlink-inside.md'));
      assert.ok(hasSymlink);
    } catch (e: unknown) {
      const err = e as NodeError;
      if (err.code !== 'EPERM') throw err;
    } finally {
      if (fs.existsSync(symlinkFile)) fs.unlinkSync(symlinkFile);
      if (fs.existsSync(realFile)) fs.unlinkSync(realFile);
    }
  });
});


import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { PALEE_ARGV, CLI_SPAWN_TIMEOUT_MS } from './palee-cli';

/**
 * #548 A20: `assess` and `review` refuse an empty or whitespace-only topic
 * before `loadConfig`, because passing it on would reach
 * `resolveTopicQuery`, where `includes('')` matches every topic — a
 * single-topic vault would silently assess or review the one topic the query
 * never named.
 *
 * These launch the real CLI because the *position* of the refusal is what is
 * under test: the process must exit `2` with the one message even when no
 * vault is configured, and it must not echo or write a configured vault it
 * never resolved.
 */
describe('CLI empty-topic refusals (#548 A20)', () => {
  /** Repository root the spawned CLI runs from. */
  const ROOT = path.resolve(__dirname, '..');
  let tempDir: string;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-empty-topic-'));
  });

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /**
   * Runs the real CLI through the shared launch prefix (`PALEE_ARGV`: the
   * prebuilt dist entry normally, the TypeScript sources behind tsx under
   * coverage) with `PALEE_CONFIG_DIR` pointed at `configDir`, capturing exit
   * status, stdout and stderr instead of throwing on a non-zero exit.
   */
  function runCLI(args: string[], configDir: string): { status: number; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, [...PALEE_ARGV, ...args], {
      cwd: ROOT,
      env: { ...process.env, PALEE_CONFIG_DIR: configDir },
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: CLI_SPAWN_TIMEOUT_MS,
    });
    return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }

  /** The four refusals every test below exercises, with a label for failures. */
  const EMPTY_INVOCATIONS: Array<{ args: string[]; label: string }> = [
    { args: ['assess', '', '--conceptual', '0.5'], label: "assess ''" },
    { args: ['assess', '   ', '--conceptual', '0.5'], label: "assess '   '" },
    { args: ['review', '', '3'], label: "review ''" },
    { args: ['review', '   ', '3'], label: "review '   '" },
  ];

  test('an empty or whitespace topic refuses with exit 2 before the vault is resolved', () => {
    // An empty config dir holds no `config.json`, so `loadConfig` would find no
    // vault and `resolveVaultTarget` would report that — unless the refusal
    // already happened, which is the point.
    const configDir = fs.mkdtempSync(path.join(tempDir, 'cfg-empty-'));

    for (const { args, label } of EMPTY_INVOCATIONS) {
      const result = runCLI(args, configDir);
      assert.strictEqual(
        result.status,
        2,
        `${label}: expected exit 2, got ${result.status}: ${result.stdout}${result.stderr}`
      );
      assert.ok(result.stderr.includes('Error: No topic specified'), `${label}: ${result.stderr}`);
      assert.doesNotMatch(
        result.stderr,
        /Vault path|set-vault/,
        `${label} must refuse before vault resolution, not report the unconfigured vault: ${result.stderr}`
      );
      assert.strictEqual(result.stdout, '', `${label} must not resolve or echo a vault`);
    }
  });

  test('an empty topic writes nothing to a configured vault', () => {
    const vaultDir = fs.mkdtempSync(path.join(tempDir, 'vault-'));
    const notePath = path.join(vaultDir, 'alpha.md');
    const note = ['---', 'palee_id: T-alpha', 'palee_schema: 1', 'title: Alpha', '---', '', '# Alpha', ''].join('\n');
    fs.writeFileSync(notePath, note);

    const configDir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    const setVault = runCLI(['config', 'set-vault', vaultDir], configDir);
    assert.strictEqual(setVault.status, 0, `set-vault failed: ${setVault.stderr}`);

    // The note is the only topic, so an empty query that were passed on would
    // resolve to it (`includes('')` matches anything) and a review/assessment
    // would rewrite it. Byte-identity is the proof that no write happened.
    const before = fs.readFileSync(notePath);
    for (const { args, label } of EMPTY_INVOCATIONS) {
      const result = runCLI(args, configDir);
      assert.strictEqual(
        result.status,
        2,
        `${label}: expected exit 2, got ${result.status}: ${result.stdout}${result.stderr}`
      );
      assert.ok(result.stderr.includes('Error: No topic specified'), `${label}: ${result.stderr}`);
      assert.doesNotMatch(
        result.stderr,
        /No topic found matching|Multiple topics match/,
        `${label} must refuse before topic resolution: ${result.stderr}`
      );
      assert.strictEqual(result.stdout, '', `${label} must not echo the vault`);
      assert.deepStrictEqual(fs.readFileSync(notePath), before, `${label} must leave the note byte-identical`);
    }
  });
});

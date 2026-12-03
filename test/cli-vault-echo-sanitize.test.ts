import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { PALEE_ARGV, CLI_SPAWN_TIMEOUT_MS } from './palee-cli';

/**
 * The vault echo names the config file and the vault a mutating command acts
 * on. Both strings come from configuration, and `PALEE_CONFIG_DIR` is
 * caller-controlled, so a control character in either must not reach the
 * terminal as an action (#548 A15/A43).
 *
 * The config directory itself carries the ESC byte: POSIX allows it in a
 * filename, Windows does not, so the test is skipped there rather than
 * pretending the vector exists.
 */
describe('CLI vault echo is display-sanitised (#548 A15/A43)', () => {
  const ROOT = path.resolve(__dirname, '..');
  let tempDir: string;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-vault-echo-'));
  });

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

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

  test('an ESC in the config path is stripped from the echoed lines', (t) => {
    if (process.platform === 'win32') {
      t.skip('Win32 filenames cannot carry a control character, so the vector does not exist here');
      return;
    }

    const vaultDir = fs.mkdtempSync(path.join(tempDir, 'vault-'));
    fs.writeFileSync(path.join(vaultDir, 'alpha.md'), '---\npalee_id: T-alpha\npalee_schema: 1\n---\n');
    const configDir = path.join(tempDir, 'cfg-\u001b[31m');
    fs.mkdirSync(configDir, { recursive: true });

    const setVault = runCLI(['config', 'set-vault', vaultDir], configDir);
    assert.strictEqual(setVault.status, 0, `set-vault failed: ${setVault.stderr}`);

    // `adopt --undo` echoes the target before it checks the requested path;
    // a missing target is enough to reach the echo without writing anything.
    const result = runCLI(['adopt', '--undo', 'does-not-exist.md'], configDir);
    assert.match(result.stdout, /• Vault:/);
    assert.match(result.stdout, /• Config:/);
    assert.ok(!result.stdout.includes('\u001b'), `ESC survived the echo: ${JSON.stringify(result.stdout)}`);
  });
});

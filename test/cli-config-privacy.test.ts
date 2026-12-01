/**
 * The privacy stamp must survive a config reload (#636 AC#7).
 *
 * `loadConfig()` rebuilds a config from an allowlist of known fields. A field that
 * is not on that list is dropped on read and then erased by the next write — so the
 * notice would re-prompt forever while the file silently lost its consent record.
 * Driven through the CLI because the allowlist is internal to the config module.
 */

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PALEE_ARGV } from './palee-cli';

function run(args: string[], configDir: string): Promise<{ status: number; stderr: string }> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, PALEE_CONFIG_DIR: configDir };
    delete env.PALEE_API_KEY;
    const child = spawn(process.execPath, [...PALEE_ARGV, ...args], {
      cwd: path.resolve(__dirname, '..'),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 60_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code ?? 1, stderr });
    });
  });
}

describe('privacy notice state survives a reload (#636 AC#7)', () => {
  let tempDir = '';

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-privacy-'));
  });

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('a config write keeps the acknowledgement and its origin', async () => {
    const configDir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    const configPath = path.join(configDir, 'config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        model: 'first-model',
        baseUrl: 'https://gw.example/v1',
        aiPrivacyNoticeSeen: true,
        aiPrivacyNoticeOrigin: 'https://gw.example',
      }),
      'utf8'
    );

    const result = await run(['config', 'set-model', 'second-model'], configDir);
    assert.strictEqual(result.status, 0, result.stderr);

    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    assert.strictEqual(saved.model, 'second-model', 'the write itself must land');
    assert.strictEqual(saved.aiPrivacyNoticeSeen, true, 'the acknowledgement must survive the reload');
    assert.strictEqual(saved.aiPrivacyNoticeOrigin, 'https://gw.example');
  });
});

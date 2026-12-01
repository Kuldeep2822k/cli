/**
 * Privacy-notice wiring in the CLI (#636 AC#7).
 *
 * Two things are proven here. The contract table is unit-tested elsewhere; this file
 * proves the *wiring* — the notice is shown before the first request to an endpoint,
 * recorded so it is not repeated, and shown again when the endpoint changes — and that
 * `loadConfig()` does not drop the stamp, which rebuilds configs from an allowlist and
 * would otherwise erase the consent record on the next write.
 */

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { PALEE_ARGV } from './palee-cli';

function run(
  args: string[],
  configDir: string
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, PALEE_CONFIG_DIR: configDir };
    delete env.PALEE_API_KEY;
    const child = spawn(process.execPath, [...PALEE_ARGV, ...args], {
      cwd: path.resolve(__dirname, '..'),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 60_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code ?? 1, stdout, stderr });
    });
  });
}

const writeConfig = (dir: string, baseUrl: string): void => {
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ model: 'test-model', baseUrl, apiKey: 'testkey-notice-4c7e21' }),
    'utf8'
  );
};

const readConfig = (dir: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')) as Record<string, unknown>;

const completionServer = (): http.Server =>
  http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
  });

describe('privacy notice wiring (#636 AC#7)', () => {
  let tempDir = '';
  let server: http.Server;
  let base = '';

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-notice-'));
    server = completionServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('the first request to an endpoint is preceded by the notice, and the stamp persists', async () => {
    const dir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    writeConfig(dir, base);

    const result = await run(['config', 'test-connection'], dir);

    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stderr, /Privacy notice/, 'the notice must be shown before the request');
    assert.match(result.stderr, /Authorization header/, 'it must say what actually leaves');

    const saved = readConfig(dir);
    assert.strictEqual(saved.aiPrivacyNoticeSeen, true, 'showing the notice must be recorded');
    assert.strictEqual(saved.aiPrivacyNoticeOrigin, base);
  });

  test('a second run against the same endpoint does not repeat the notice', async () => {
    const dir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    writeConfig(dir, base);
    assert.strictEqual((await run(['config', 'test-connection'], dir)).status, 0);

    const second = await run(['config', 'test-connection'], dir);

    assert.strictEqual(second.status, 0, second.stderr);
    assert.doesNotMatch(second.stderr, /Privacy notice/, 'once per endpoint, not once per run');
  });

  test('pointing the client at a different endpoint shows the notice again', async () => {
    const dir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    writeConfig(dir, base);
    assert.strictEqual((await run(['config', 'test-connection'], dir)).status, 0);

    const other = completionServer();
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    try {
      const otherBase = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
      // Keep the existing stamp: the point of this test is a changed origin, not a
      // missing acknowledgement. Rewriting the file wholesale would test `first-run`.
      const before = readConfig(dir);
      fs.writeFileSync(
        path.join(dir, 'config.json'),
        JSON.stringify({ ...before, baseUrl: otherBase }),
        'utf8'
      );

      const result = await run(['config', 'test-connection'], dir);

      assert.strictEqual(result.status, 0, result.stderr);
      assert.match(result.stderr, /Privacy notice/, 'a new endpoint is a new disclosure');
      assert.strictEqual(readConfig(dir).aiPrivacyNoticeOrigin, otherBase);
    } finally {
      other.closeAllConnections();
      await new Promise<void>((resolve) => other.close(() => resolve()));
    }
  });

  test('the notice is shown even when the request then fails', async () => {
    const dir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    // Nothing listens on port 1: the request fails, but the disclosure already happened.
    writeConfig(dir, 'http://127.0.0.1:1/v1');

    const result = await run(['config', 'test-connection'], dir);

    assert.strictEqual(result.status, 5, result.stderr);
    assert.match(result.stderr, /Privacy notice/, 'an unreachable endpoint is still a disclosure');
  });

  test('a corrupt config is not overwritten by the notice stamp', async () => {
    const dir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    const corrupt = '{ "model": "test-model", "baseUrl": "http://127.0.0.1:1/v1", }';
    fs.writeFileSync(path.join(dir, 'config.json'), corrupt, 'utf8');

    const result = await run(['config', 'test-connection'], dir);

    assert.notStrictEqual(result.status, 0, 'a corrupt config must not look like a success');
    assert.strictEqual(
      fs.readFileSync(path.join(dir, 'config.json'), 'utf8'),
      corrupt,
      'the unreadable file must survive so the user can repair it'
    );
  });

  test('a config write keeps the acknowledgement and its origin', async () => {
    const dir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        model: 'first-model',
        baseUrl: base,
        aiPrivacyNoticeSeen: true,
        aiPrivacyNoticeOrigin: 'http://127.0.0.1:1',
      }),
      'utf8'
    );

    const result = await run(['config', 'set-model', 'second-model'], dir);

    assert.strictEqual(result.status, 0, result.stderr);
    const saved = readConfig(dir);
    assert.strictEqual(saved.model, 'second-model');
    assert.strictEqual(saved.aiPrivacyNoticeSeen, true, 'the acknowledgement must survive the reload');
    assert.strictEqual(saved.aiPrivacyNoticeOrigin, 'http://127.0.0.1:1');
  });
});

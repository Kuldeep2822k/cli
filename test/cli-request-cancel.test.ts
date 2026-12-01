/**
 * CLI-level cancellation (#636, AC#6).
 *
 * The adapter-level abort is already proven in `test/ai-provider.test.ts:413-431`.
 * What was never proven is the CLI half: that a real `palee` process, sitting in a
 * request against a peer that never answers, stops when the user hits ctrl-c instead
 * of waiting out the 30 s deadline.
 *
 * Driven through the CLI path on purpose: an in-process test would prove the helper,
 * not that `config test-connection` actually passes the signal.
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

describe('a ctrl-c during a provider request cancels it (#636 AC#6)', () => {
  let tempDir = '';
  let server: http.Server;
  let base = '';
  const sockets = new Set<import('node:net').Socket>();

  before(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-cancel-'));
    // A peer that accepts the request and never answers: the child is only released
    // by an abort or by its own deadline, which is exactly the distinction under test.
    server = http.createServer((_req, _res) => {
      // Deliberately no writeHead/end.
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('SIGINT aborts the in-flight request and exits 5 without waiting 30 s', {
    // Measured on Windows: with handlers installed for SIGINT/SIGTERM/SIGBREAK, a
    // spawned child is terminated by the OS (`signal=SIGINT`, handler never runs), so
    // this can only be proven where signals are real. CI runs it on Linux; the
    // composition and the signal plumbing are covered platform-independently in
    // test/cli-provider-probe.test.ts.
    skip:
      process.platform === 'win32'
        ? 'Windows cannot deliver SIGINT to a spawned child; proven in CI on Linux'
        : false,
  }, async () => {
    const configDir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    fs.writeFileSync(
      path.join(configDir, 'config.json'),
      JSON.stringify({ baseUrl: base, apiKey: 'testkey-cancel-1a2b3c', model: 'test-model' }),
      'utf8'
    );

    const startedAt = Date.now();
    const result = await new Promise<{ status: number; stdout: string; stderr: string }>(
      (resolve) => {
        const env: NodeJS.ProcessEnv = { ...process.env, PALEE_CONFIG_DIR: configDir };
        delete env.PALEE_API_KEY;
        const child = spawn(process.execPath, [...PALEE_ARGV, 'config', 'test-connection'], {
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

        // Interrupt only once the request is actually in flight: the handler is
        // installed immediately before the call, and a runner slow enough to still be
        // booting at 500 ms would die from the default disposition instead.
        let interrupted = false;
        const interrupt = (): void => {
          if (interrupted) return;
          interrupted = true;
          child.kill('SIGINT');
        };
        const onRequest = (): void => {
          server.off('request', onRequest);
          setTimeout(interrupt, 50);
        };
        server.on('request', onRequest);
        // Backstop for the case where the child never reaches the wire at all.
        const interrupter = setTimeout(interrupt, 5_000);
        // Hard stop: without this a regression that ignores the signal costs the
        // whole suite 30 s instead of failing in ten.
        const bailout = setTimeout(() => child.kill('SIGKILL'), 10_000);

        child.on('close', (code) => {
          server.off('request', onRequest);
          clearTimeout(interrupter);
          clearTimeout(bailout);
          resolve({ status: code ?? 1, stdout, stderr });
        });
      }
    );

    const elapsed = Date.now() - startedAt;
    assert.strictEqual(result.status, 5, `expected the I/O class; got ${result.status}\n${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /cancelled/i, 'the failure must say it was cancelled, not that it timed out');
    assert.ok(elapsed < 10_000, `the process waited ${elapsed} ms; cancellation did not happen`);
  });
});

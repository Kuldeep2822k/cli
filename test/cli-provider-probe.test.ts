/**
 * The two halves of CLI cancellation that CAN be proven on every platform
 * (#636, AC#6).
 *
 * Windows cannot deliver SIGINT to a spawned child — verified on this host: with
 * handlers installed for SIGINT/SIGTERM/SIGBREAK, `child.kill()` terminated the
 * process with `signal=SIGINT` and the handler never ran. So the cross-process test
 * is skipped there and CI covers it on Linux; these tests prove the composition and
 * the signal plumbing without depending on OS signal delivery.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { ProviderError, resolveProviderSettings, type Transport } from '../src/ai/provider';
import { probeProvider } from '../src/cli/provider-probe';
import { requestAbortScope } from '../src/cli/request-abort';

const KEY = 'testkey-probe-9c4f10';

function settings() {
  return resolveProviderSettings(
    { baseUrl: 'https://gw.example/v1', apiKey: KEY, model: 'test-model' },
    {}
  );
}

describe('requestAbortScope (#636 AC#6)', () => {
  test('a SIGINT aborts the scope signal', () => {
    const scope = requestAbortScope();
    try {
      assert.strictEqual(scope.signal.aborted, false);
      process.emit('SIGINT');
      assert.strictEqual(scope.signal.aborted, true, 'the signal must abort in-flight work');
    } finally {
      scope.dispose();
    }
  });

  test('dispose removes the listener so a later SIGINT is not swallowed', () => {
    const scope = requestAbortScope();
    scope.dispose();
    process.emit('SIGINT');
    assert.strictEqual(scope.signal.aborted, false);
  });
});

describe('probeProvider passes the signal to the adapter (#636 AC#6)', () => {
  test('an abort mid-flight surfaces as a cancellation, not a timeout', async () => {
    const controller = new AbortController();
    const transport: Transport = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        // Never resolves: only the abort releases this promise.
      });

    setTimeout(() => controller.abort(), 20);

    await assert.rejects(
      () => probeProvider(settings(), { transport, signal: controller.signal, timeoutMs: 30_000 }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError);
        assert.strictEqual(err.kind, 'network');
        assert.match(err.message, /cancelled/i, 'a cancellation must not be reported as a timeout');
        return true;
      }
    );
  });

  test('a rejected construction does not leave signal listeners behind', async () => {
    const before = process.listenerCount('SIGINT');
    await assert.rejects(() =>
      // Hand-built settings bypass resolution, so the constructor's own validation is
      // what throws — after the scope exists. A leak here swallows every later ctrl-c.
      probeProvider({ baseUrl: 'not a url', model: 'test-model', keySource: 'config' })
    );
    assert.strictEqual(process.listenerCount('SIGINT'), before);
  });

  test('a probe makes one transport try, preserving the single 30 s budget', async () => {
    const calls: string[] = [];
    const transport: Transport = async (url) => {
      calls.push(url);
      return new Response(JSON.stringify({ error: 'down' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    };

    await assert.rejects(() => probeProvider(settings(), { transport }));

    assert.strictEqual(calls.length, 1, 'three 30 s tries would turn a 30 s check into ~91 s');
  });

  test('a reachable provider returns the reply and its round-trip time', async () => {
    const transport: Transport = async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const result = await probeProvider(settings(), { transport });
    assert.strictEqual(result.reply.text, 'OK');
    assert.ok(result.elapsedMs >= 0);
    assert.match(result.endpoint, /\/chat\/completions$/);
  });
});

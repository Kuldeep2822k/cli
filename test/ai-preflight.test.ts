/**
 * Provider preflight (#636, AC#1 and AC#3).
 *
 * `config test-connection` is a real completion with a 30 s budget, which is the
 * wrong tool before every interactive call: a dead endpoint should fail in about
 * two and a half seconds, and the failure should point at commands that work
 * offline. These tests pin the timeout default, the abort behaviour, and the
 * offline-alternative wording.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_PREFLIGHT_TIMEOUT_MS,
  describePreflightFailure,
  preflight,
} from '../src/ai/preflight';
import { ProviderError, type Transport } from '../src/ai/provider';

const KEY = 'testkey-preflight-71c9da';

function settingsConfig() {
  return {
    vaultPath: 'C:/vault',
    aiProvider: 'openai',
    model: 'test-model',
    baseUrl: 'https://gw.example/v1',
    apiKey: KEY,
  };
}

function recorder(handler: Transport): { transport: Transport; calls: string[] } {
  const calls: string[] = [];
  const transport: Transport = async (url, init) => {
    calls.push(url);
    return handler(url, init);
  };
  return { transport, calls };
}

const jsonResponse = (payload: unknown, status = 200): Response =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const completion = (): Response =>
  new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

describe('provider preflight (#636 AC#1)', () => {
  test('the default budget is 2.5 seconds, not the adapter 30 s', () => {
    assert.strictEqual(DEFAULT_PREFLIGHT_TIMEOUT_MS, 2_500);
  });

  test('a dead endpoint fails within the budget instead of hanging', async () => {
    let aborted = false;
    const transport: Transport = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      });

    await assert.rejects(
      () => preflight(settingsConfig(), { transport, timeoutMs: 20 }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError, 'expected a classified ProviderError');
        assert.strictEqual(err.kind, 'network');
        assert.match(err.message, /20 ms/);
        return true;
      }
    );
    assert.strictEqual(aborted, true, 'the request must be aborted, not merely abandoned');
  });

  test('a reachable endpoint resolves and sends exactly one small request', async () => {
    const { transport, calls } = recorder(async () => completion());

    const result = await preflight(settingsConfig(), { transport, timeoutMs: 2_500 });

    assert.strictEqual(result.reachable, true);
    assert.strictEqual(calls.length, 1);
    assert.match(calls[0] ?? '', /\/chat\/completions$/);
  });

  test('the probe sends no optional sampling fields a deployment may reject', async () => {
    const bodies: Record<string, unknown>[] = [];
    const transport: Transport = async (_url, init) => {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return completion();
    };

    await preflight(settingsConfig(), { transport });

    // `max_tokens` and `temperature` are optional in the adapter for exactly this
    // reason: reasoned deployments (gpt-5 family among them) reject them outright,
    // and a probe that sends them reports a working provider as broken.
    for (const field of ['max_tokens', 'temperature', 'response_format']) {
      assert.strictEqual(
        Object.prototype.hasOwnProperty.call(bodies[0] ?? {}, field),
        false,
        `the probe must not send ${field}`
      );
    }
    assert.deepStrictEqual(Object.keys(bodies[0] ?? {}).sort(), ['messages', 'model']);
  });

  test('a preflight makes one attempt, so the 2.5 s budget is a real budget', async () => {
    const { transport, calls } = recorder(async () => jsonResponse({ error: 'down' }, 503));

    await assert.rejects(() => preflight(settingsConfig(), { transport, timeoutMs: 2_500 }));

    assert.strictEqual(calls.length, 1, 'retrying would multiply the budget past 2.5 s');
  });
});

describe('preflight failure messaging (#636 AC#3)', () => {
  test('a failed preflight names the offline commands', () => {
    const message = describePreflightFailure(
      new ProviderError('network', 'Could not reach gw.example: no route')
    );
    assert.match(message, /palee review/);
    assert.match(message, /palee progress/);
    assert.match(message, /no route/);
  });

  test('a credential failure keeps the provider wording and still offers the offline path', () => {
    const message = describePreflightFailure(
      new ProviderError('provider', 'Provider returned HTTP 401 at https://gw.example', 401)
    );
    assert.match(message, /HTTP 401/);
    assert.match(message, /palee review/);
  });
});

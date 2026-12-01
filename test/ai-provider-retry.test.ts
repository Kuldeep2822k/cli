/**
 * Retry policy for transient provider failures (#636, AC#4).
 *
 * The adapter was proven against one short call and has no notion of a retryable
 * status: every non-2xx becomes a terminal provider error. These tests pin the
 * transport-level policy — 429/503 are retried inside one attempt(), with a
 * bounded budget and a breaker — using an injected clock so nothing waits.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  OpenAICompatibleProvider,
  ProviderError,
  resolveProviderSettings,
  type Transport,
} from '../src/ai/provider';

type RecordedCall = { url: string; init: RequestInit };
type Handler = (call: number, init: RequestInit) => Response | Promise<Response>;

function recorder(handler: Handler): { transport: Transport; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const transport: Transport = async (url, init) => {
    calls.push({ url, init });
    return handler(calls.length, init);
  };
  return { transport, calls };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function completion(content: string): Response {
  return jsonResponse({ choices: [{ message: { content } }] });
}

const KEY = 'testkey-retry-3d81b4';

function settings() {
  return resolveProviderSettings(
    { baseUrl: 'https://gw.example/v1', apiKey: KEY, model: 'test-model' },
    {}
  );
}

/** A sleep that records nothing and returns immediately: no test waits on real time. */
const instant = async (_ms: number): Promise<void> => {};

function providerFor(handler: Handler, options: Record<string, unknown> = {}) {
  const { transport, calls } = recorder(handler);
  const p = new OpenAICompatibleProvider(settings(), { transport, ...options });
  return { p, calls };
}

describe('transient failure retries (#636 AC#4)', () => {
  test('a 429 is retried once and the retry reply is returned', async () => {
    const { p, calls } = providerFor(
      (call) => (call === 1 ? jsonResponse({ error: 'rate limited' }, 429) : completion('OK')),
      { retry: { sleep: instant, random: () => 0 } }
    );

    const reply = await p.complete({ messages: [{ role: 'user', content: 'ping' }] });

    assert.strictEqual(reply.text, 'OK');
    assert.strictEqual(calls.length, 2, 'expected one transport retry, not a second logical attempt');
  });

  test('the breaker opens after three consecutive transient failures and fails fast', async () => {
    let clock = 1_000;
    const { p, calls } = providerFor(
      () => jsonResponse({ error: 'provider down' }, 503),
      {
        retry: {
          sleep: instant,
          random: () => 0,
          maxTransportTries: 1,
          breakerThreshold: 3,
          breakerCooldownMs: 5_000,
          now: () => clock,
        },
      }
    );

    const request = { messages: [{ role: 'user' as const, content: 'ping' }] };
    await assert.rejects(() => p.complete(request));
    await assert.rejects(() => p.complete(request));
    await assert.rejects(() => p.complete(request));
    assert.strictEqual(calls.length, 3, 'one round trip per failed attempt');

    await assert.rejects(
      () => p.complete(request),
      /failed 3 times in a row/
    );
    assert.strictEqual(calls.length, 3, 'an open breaker must not send a request');

    clock += 5_001;
    await assert.rejects(() => p.complete(request));
    assert.strictEqual(calls.length, 4, 'after the cooldown one trial request is allowed');
  });

  test('the open-breaker message reports the cooldown actually configured', async () => {
    const clock = 0;
    const { p } = providerFor(() => jsonResponse({ error: 'down' }, 503), {
      retry: {
        sleep: instant,
        random: () => 0,
        maxTransportTries: 1,
        breakerThreshold: 1,
        breakerCooldownMs: 5_000,
        now: () => clock,
      },
    });

    await assert.rejects(() => p.complete({ messages: [{ role: 'user', content: 'ping' }] }));
    await assert.rejects(
      () => p.complete({ messages: [{ role: 'user', content: 'ping' }] }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError);
        assert.match(err.message, /5000 ms/, 'a caller told "1s" will retry into an open breaker');
        return true;
      }
    );
  });
});

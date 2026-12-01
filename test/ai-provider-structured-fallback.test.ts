/**
 * Structured-output fallback (#636, AC#5).
 *
 * The adapter asks for `response_format: { type: 'json_object' }`. Some
 * OpenAI-compatible endpoints reject that field with HTTP 400. Today that is a
 * terminal failure. The fallback is deliberately rationed: it consumes the same
 * single retry INV-39 allows, so a request gets either the JSON-parse retry or the
 * fallback retry — never both.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  OpenAICompatibleProvider,
  ProviderError,
  resolveProviderSettings,
  type Transport,
} from '../src/ai/provider';

type Call = { body: Record<string, unknown> };
type Handler = (call: number, body: Record<string, unknown>) => Response;

function recorder(handler: Handler): { transport: Transport; calls: Call[] } {
  const calls: Call[] = [];
  const transport: Transport = async (_url, init) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ body });
    return handler(calls.length, body);
  };
  return { transport, calls };
}

const json = (payload: unknown, status = 200): Response =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const completion = (content: string, status = 200): Response =>
  json({ choices: [{ message: { content } }] }, status);

const KEY = 'testkey-fallback-55ae12';

function providerFor(handler: Handler) {
  const { transport, calls } = recorder(handler);
  const settings = resolveProviderSettings(
    { baseUrl: 'https://gw.example/v1', apiKey: KEY, model: 'test-model' },
    {}
  );
  const p = new OpenAICompatibleProvider(settings, { transport });
  return { p, calls };
}

const jsonRequest = (): { messages: [{ role: 'user'; content: string }]; expectJson: true } => ({
  messages: [{ role: 'user', content: 'give me json' }],
  expectJson: true,
});

describe('structured-output fallback (#636 AC#5)', () => {
  test('a 400 on response_format retries once without the field and succeeds', async () => {
    const { p, calls } = providerFor((call) =>
      call === 1 ? json({ error: 'response_format unsupported' }, 400) : completion('{"ok":true}')
    );

    const reply = await p.complete(jsonRequest());

    assert.deepStrictEqual(reply.json, { ok: true });
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(calls[0]?.body.response_format, { type: 'json_object' });
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(calls[1]?.body ?? {}, 'response_format'),
      false,
      'the fallback must not send response_format again'
    );
  });

  test('the fallback consumes the single retry: a second 400 surfaces as a provider error', async () => {
    const { p, calls } = providerFor(() => json({ error: 'still unsupported' }, 400));

    await assert.rejects(
      () => p.complete(jsonRequest()),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError);
        assert.strictEqual(err.kind, 'provider');
        assert.strictEqual(err.status, 400);
        return true;
      }
    );
    assert.strictEqual(calls.length, 2, 'never more than one fallback attempt');
  });

  test('a non-JSON fallback reply is a schema error with no third attempt', async () => {
    const { p, calls } = providerFor((call) =>
      call === 1 ? json({ error: 'response_format unsupported' }, 400) : completion('not json at all')
    );

    await assert.rejects(
      () => p.complete(jsonRequest()),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError);
        assert.strictEqual(err.kind, 'schema');
        return true;
      }
    );
    assert.strictEqual(calls.length, 2, 'the retry slot was already spent on the fallback');
  });

  test('a plain non-JSON reply still gets the INV-39 parse retry, not the fallback', async () => {
    const { p, calls } = providerFor(() => completion('still not json'));

    await assert.rejects(
      () => p.complete(jsonRequest()),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError);
        assert.strictEqual(err.kind, 'schema');
        return true;
      }
    );
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(
      calls[1]?.body.response_format,
      { type: 'json_object' },
      'the parse retry keeps asking for JSON; only a 400 triggers the fallback'
    );
  });

  test('an oversized 400 is a local refusal, so it does not spend the fallback slot', async () => {
    const oversized = 'x'.repeat(300 * 1024);
    const { p, calls } = providerFor(
      () => new Response(oversized, { status: 400, headers: { 'content-type': 'application/json' } })
    );

    await assert.rejects(() => p.complete(jsonRequest()));
    assert.strictEqual(calls.length, 1, 're-sending a body the client refused is pointless');
  });

  test('a non-JSON request is never given a fallback attempt', async () => {
    const { p, calls } = providerFor(() => json({ error: 'bad request' }, 400));

    await assert.rejects(() => p.complete({ messages: [{ role: 'user', content: 'hi' }] }));
    assert.strictEqual(calls.length, 1, 'expectJson is what makes a 400 a format rejection');
  });
});

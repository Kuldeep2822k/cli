import { describe, it } from 'node:test';
import assert from 'node:assert';
import { Readable } from 'node:stream';
import { promptConfirmation } from '../src/cli/prompt';

/**
 * #548 A15/A43: `adopt`, `adopt --undo`, `config set-base-url` and `roadmap`
 * each carried their own copy of this prompt. They accepted different answers
 * (`roadmap` took `y` but not `yes`) and answered end-of-input differently. The
 * shared helper is the union, and these cases are the contract every caller now
 * inherits.
 */

/** A writable stand-in for the stream the prompt is told to write to. */
function capture(): { stream: NodeJS.WritableStream; text: () => string } {
  const chunks: string[] = [];
  const stream = {
    write(chunk: string) {
      chunks.push(String(chunk));
      return true;
    },
  } as unknown as NodeJS.WritableStream;
  return { stream, text: () => chunks.join('') };
}

/**
 * Runs one prompt against a fake stdin holding `input`, restoring `process.stdin`
 * afterwards. `Readable.from` ends the stream after the last chunk, which is the
 * EOF case when `input` is `''`.
 */
async function ask(input: string): Promise<{ answer: boolean; written: string }> {
  const previous = process.stdin;
  const sink = capture();
  Object.defineProperty(process, 'stdin', {
    value: Object.assign(Readable.from([input]), { isTTY: false }),
    configurable: true,
    writable: true,
  });
  try {
    const answer = await promptConfirmation('Proceed? (y/N): ', sink.stream);
    return { answer, written: sink.text() };
  } finally {
    Object.defineProperty(process, 'stdin', { value: previous, configurable: true, writable: true });
  }
}

describe('promptConfirmation (#548 A15/A43)', () => {
  it('accepts y and yes, the union of what the four callers accepted', async () => {
    for (const answer of ['y\n', 'yes\n', 'Y\n', 'YES\n', ' yes \n']) {
      assert.strictEqual((await ask(answer)).answer, true, JSON.stringify(answer));
    }
  });

  it('declines every other answer', async () => {
    for (const answer of ['n\n', 'no\n', 'sure\n', '1\n']) {
      assert.strictEqual((await ask(answer)).answer, false, JSON.stringify(answer));
    }
  });

  it('writes the question to the stream it was given, not to stdout unconditionally', async () => {
    const { written } = await ask('y\n');
    assert.strictEqual(written, 'Proceed? (y/N): ');
  });

  it('declines at end-of-input instead of waiting for an answer that cannot arrive', async () => {
    // `Readable.from([''])` emits one empty chunk and then ends; readline closes
    // without calling the question callback, and the helper writes the newline the
    // missing answer would have produced before resolving `false`.
    const { answer, written } = await ask('');
    assert.strictEqual(answer, false);
    assert.strictEqual(written, 'Proceed? (y/N): \n');
  });
});

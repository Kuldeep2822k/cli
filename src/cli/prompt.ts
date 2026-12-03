/**
 * Interactive Confirmation Prompt
 * The one yes/no question in the CLI, and how it answers at EOF
 *
 * @remarks
 * Four commands had grown their own copy of this prompt (#548 A15/A43):
 * `adopt` and `adopt --undo` accepted `y`/`yes`, `config set-base-url` accepted
 * `y`/`yes` and handled Ctrl+C, and `roadmap` accepted only `y` — so a learner
 * who typed `yes` at the roadmap prompt cancelled an import they had just asked
 * to confirm. The three also disagreed about end-of-input: all of them resolved
 * "No", but only one handled Ctrl+C, and one printed its prompt through
 * `console.log`, leaving the cursor on the next line.
 *
 * This module keeps the union of the four: `yes` counts everywhere, Ctrl+C and
 * EOF both decline instead of leaving a caller awaiting a promise readline will
 * never settle, and the newline that follows the prompt goes to the stream that
 * carried it — `config` passes `stderr` under `--json` so `stdout` stays free
 * for the one machine-readable document.
 *
 * Non-interactive runs never reach here: the mutating commands refuse earlier
 * with exit `2` and tell the learner to pass `--yes`.
 */

import readline from 'readline';

/**
 * Asks a yes/no question on the terminal and resolves the answer.
 *
 * @param message - Prompt text, conventionally ending in ` (y/N): `
 * @param output - Stream receiving the prompt and its trailing newline; defaults
 * to `process.stdout`
 * @returns `true` only for `y` or `yes` (case-insensitive); `false` for every
 * other answer, for Ctrl+C, and for EOF before an answer
 *
 * @remarks
 * EOF and Ctrl+C close the readline interface without invoking the question
 * callback. The close handler settles the promise as `false` and writes the
 * newline the missing answer would have produced, so an aborted run declines,
 * the caller prints its own abort line, and nothing waits forever. `answered`
 * keeps `rl.close()` inside the callback from reporting a second answer.
 *
 * @example
 * ```typescript
 * if (!(await promptConfirmation('Proceed with adoption? (y/N): '))) {
 *   console.log('Aborted.');
 *   return;
 * }
 * ```
 */
export function promptConfirmation(
  message: string,
  output: NodeJS.WritableStream = process.stdout
): Promise<boolean> {
  const rl = readline.createInterface({
    input: process.stdin,
    output,
  });

  return new Promise((resolve) => {
    let answered = false;
    rl.once('SIGINT', () => rl.close());
    rl.once('close', () => {
      if (answered) return;
      answered = true;
      output.write('\n');
      resolve(false);
    });
    rl.question(message, (answer) => {
      answered = true;
      rl.close();
      const normalized = answer.trim().toLowerCase();
      resolve(normalized === 'y' || normalized === 'yes');
    });
  });
}

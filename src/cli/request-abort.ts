/**
 * Per-request cancellation for CLI provider calls (#636, AC#6).
 *
 * The adapter has honoured a caller `AbortSignal` since it was written, and nothing
 * in `src/cli/` ever supplied one — so ctrl-c during a slow request had no effect
 * until the 30 s deadline fired. This module is the missing half: it owns a signal
 * for exactly one request and aborts it when the user interrupts the command.
 *
 * @remarks
 * The signal is taken once, at provider construction, which means one instance has
 * one signal lifetime: an aborted signal poisons every later `complete()` on that
 * instance. Cancellation is therefore **per request** — build the provider, issue
 * the call, dispose the scope. Never hold a scope for a session.
 */

/** One request's abort scope. */
export interface RequestAbortScope {
  readonly signal: AbortSignal;
  /** Removes the signal listeners. Must run even when the request succeeds. */
  dispose(): void;
}

/** The signals that mean "the user wants out", not "the process should die mid-write". */
const INTERRUPT_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];

/**
 * Creates a scope whose signal aborts on ctrl-c / SIGTERM.
 *
 * @remarks
 * Registering a listener suppresses Node's default "die immediately" behaviour, which
 * is the point: the in-flight request is aborted, the handler reports a classified
 * failure, and the process exits through its normal path instead of being killed
 * mid-write. Disposing restores the default for any later signal.
 */
export function requestAbortScope(): RequestAbortScope {
  const controller = new AbortController();
  const onInterrupt = (): void => controller.abort();

  for (const signal of INTERRUPT_SIGNALS) {
    process.once(signal, onInterrupt);
  }

  return {
    signal: controller.signal,
    dispose(): void {
      for (const signal of INTERRUPT_SIGNALS) {
        process.removeListener(signal, onInterrupt);
      }
    },
  };
}

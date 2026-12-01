/**
 * Provider preflight (#636).
 *
 * `config test-connection` deliberately keeps the adapter's 30 s budget: it is a
 * real completion a user asked for. Before an *interactive* feature sends its first
 * request, the same 30 s is a hang, not a wait — so interactive consumers call
 * `preflight()` instead, which spends a short configurable budget and fails with a
 * message that points at the commands which need no provider at all.
 *
 * @remarks
 * This module is in `src/ai/` and calls no socket primitive itself — it drives the
 * adapter, so the INV-29 boundary (`src/ai/provider.ts` is the only socket owner)
 * is unchanged. It also imports no CLI config loading: the caller loads the config
 * and passes it in, so the AI layer stays independent of the CLI layer.
 */

import type { PaleeConfig } from '../types';
import {
  OpenAICompatibleProvider,
  type ProviderOptions,
  resolveProviderSettings,
} from './provider';

/**
 * The budget for a preflight probe. Deliberately short: `planning/ai_module_design.md`
 * (Error Handling) asks for 2.5 seconds, and an interactive command that waits longer
 * than that is indistinguishable from one that has hung.
 */
export const DEFAULT_PREFLIGHT_TIMEOUT_MS = 2_500;

/** Options for one probe: the adapter's seam, unchanged. */
export type PreflightOptions = ProviderOptions;

/** What a successful probe reports. */
export interface PreflightResult {
  reachable: true;
  /** Round-trip time of the probe, in milliseconds. */
  latencyMs: number;
  /** The exact endpoint that answered, so a misconfigured base URL is obvious. */
  endpoint: string;
}

/**
 * Sends one short request, well within the interactive budget.
 *
 * @param config - An already-loaded config; this layer never loads it itself.
 * @param options - Transport/timeout/signal overrides, injected in tests.
 * @throws {@link ProviderError} classified exactly as a normal request would be, so
 * the caller maps it through `exitCodeFor` rather than inventing a second taxonomy.
 */
export async function preflight(
  config: PaleeConfig,
  options: PreflightOptions = {}
): Promise<PreflightResult> {
  const settings = resolveProviderSettings(config, options.env);
  const provider = new OpenAICompatibleProvider(settings, {
    ...options,
    timeoutMs: options.timeoutMs ?? DEFAULT_PREFLIGHT_TIMEOUT_MS,
    // One transport try, always. `timeoutMs` bounds a single try, so retrying inside
    // the probe would turn a 2.5 s budget into 2.5 s x tries plus backoff — the exact
    // hang the budget exists to prevent. Reachability is a yes/no question.
    retry: { ...options.retry, maxTransportTries: 1 },
  });

  const startedAt = Date.now();
  // The cheapest request the adapter can make: no JSON mode, and deliberately no
  // max_tokens — the adapter leaves that field optional because newer reasoning
  // deployments reject it, and a probe that sends it fails against a provider that
  // would serve a normal completion fine.
  await provider.complete({
    messages: [{ role: 'user', content: 'ping' }],
  });

  return {
    reachable: true,
    latencyMs: Date.now() - startedAt,
    endpoint: provider.url,
  };
}

/**
 * The consumer-facing failure text.
 *
 * @remarks
 * `planning/ai_module_design.md` (:246) requires the failure to suggest deterministic
 * offline commands. Naming them here, once, is why consumers do not each invent their
 * own consolation message.
 */
export function describePreflightFailure(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return (
    `${detail}\n\n` +
    'The AI provider is not usable right now. These commands work fully offline: ' +
    '`palee review`, `palee progress`.'
  );
}

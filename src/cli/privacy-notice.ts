/**
 * The first-run privacy notice state, settled once for every AI consumer
 * (#636 AC#7).
 *
 * @remarks
 * Preflight sends a real request to the configured endpoint — it is not a config
 * check — so a feature that promises "notice before the first send" is lying if the
 * notice comes after preflight. The ordering is therefore: notice, then preflight.
 *
 * State is deliberately two fields, not one: a bare boolean cannot tell a user who
 * changed providers that a *different* endpoint is now receiving their notes.
 */

import type { PaleeConfig } from '../types';

/** Why the notice is being shown, or that it is not. */
export type PrivacyNoticeDecision =
  | { show: false; reason: 'acknowledged' }
  | { show: true; reason: 'first-run' | 'origin-changed' | 'no-endpoint' };

/**
 * The text shown before the first request to a given endpoint.
 *
 * @remarks
 * It states what actually leaves the machine, because "privacy notice" is otherwise a
 * label the user has to take on faith. Rendered by the caller so this module stays
 * free of console and file I/O.
 */
export function privacyNoticeText(config: PaleeConfig): string {
  const origin = privacyOrigin(config) ?? 'the configured endpoint';
  return [
    'Privacy notice — one request is about to be sent to a third party.',
    `  Endpoint: ${origin}`,
    '  Sent: your model choice, the prompt text, and the Authorization header carrying your API key.',
    '  Not sent: your vault, note contents, session history, or file paths.',
    '  Shown once per endpoint. Changing palee config set-base-url shows it again.',
  ].join('\n');
}

/** The origin a config talks to, or `null` when no usable base URL is set. */
export function privacyOrigin(config: PaleeConfig): string | null {
  const raw = config.baseUrl;
  if (raw === undefined || raw.trim() === '') return null;
  try {
    return new URL(raw).origin;
  } catch {
    // An unparseable base URL is a config error the provider will report properly;
    // it is not a reason to display a consent prompt.
    return null;
  }
}

/**
 * Whether the consumer must show the notice before its first request.
 *
 * @remarks
 * `no-endpoint` is a show: a user who has not configured a provider yet is exactly
 * the person who needs to read what a request would send.
 */
export function shouldShowPrivacyNotice(config: PaleeConfig): PrivacyNoticeDecision {
  const origin = privacyOrigin(config);
  if (origin === null) return { show: true, reason: 'no-endpoint' };
  if (config.aiPrivacyNoticeSeen !== true) return { show: true, reason: 'first-run' };
  if (config.aiPrivacyNoticeOrigin !== origin) return { show: true, reason: 'origin-changed' };
  return { show: false, reason: 'acknowledged' };
}

/**
 * The config patch to persist once the notice has been shown.
 *
 * @remarks
 * Persisting at *show* time, not at accept time, is what stops a second consumer
 * from re-prompting mid-flow; the alternative is a prompt per feature per session.
 */
export function privacyNoticeStamp(config: PaleeConfig): Pick<
  PaleeConfig,
  'aiPrivacyNoticeSeen' | 'aiPrivacyNoticeOrigin'
> {
  const origin = privacyOrigin(config);
  return origin === null
    ? { aiPrivacyNoticeSeen: true }
    : { aiPrivacyNoticeSeen: true, aiPrivacyNoticeOrigin: origin };
}

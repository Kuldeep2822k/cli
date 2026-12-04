/**
 * JSON Boundary Contract
 *
 * @remarks
 * The one home for the shapes every `--json` / `PALEE_JSON` document uses at
 * the process boundary (WS4-007):
 *
 * - **Errors**: every machine-readable failure is one envelope,
 *   `{ status: 'error', error: string, ...fields }`. Command-specific fields
 *   (`remedy`, `valid_actions`, `matches`) ride along; consumers can tell an
 *   error document from a success document by `status` without inspecting the
 *   stream it arrived on.
 * - **Mastery**: a topic-level score is emitted as `mastery` (canonical). The
 *   historical `topic_mastery` spelling stays alongside it as a deprecated
 *   alias until v2, so a v1.x parser keeps working while new consumers have
 *   one name to read.
 * - **Due dates**: `due_at` is an ISO 8601 timestamp (or `null`) at the
 *   boundary. Stored notes may spell it as `YYYY-MM-DD` or as an ISO
 *   timestamp; the read path accepts both and the boundary has one output
 *   type.
 *
 * This module is CLI-internal: it is not re-exported from the package barrel.
 */

import { normalizeDueDate } from '../application/due-topics';

/**
 * The canonical topic-mastery fields, including the deprecated alias.
 *
 * @param mastery - Normalized topic mastery in `[0.0, 1.0]`
 * @returns `{ mastery, topic_mastery }` with both keys carrying the same value
 *
 * @remarks
 * Emit this object's fields wherever a topic-level mastery appears in JSON.
 * `mastery` is canonical; `topic_mastery` is the v1.x spelling and is marked
 * deprecated in the docs. Do not remove the alias before v2 — a downstream
 * parser may still read it, and the package follows semver.
 */
export function masteryFields(mastery: number): { mastery: number; topic_mastery: number } {
  return { mastery, topic_mastery: mastery };
}

/**
 * Converts a stored `due_at` value into the boundary representation.
 *
 * @param raw - Stored value: a date-only string, an ISO timestamp, a `Date`,
 * `null`, or `undefined`
 * @returns An ISO 8601 timestamp string, or `null` when the value is absent or
 * unreadable
 *
 * @remarks
 * Both storage spellings are accepted on read through
 * {@link normalizeDueDate}; the output is always the one boundary type. A
 * date-only value is interpreted by the shared due-date reader, so this
 * helper can never disagree with the scheduling comparison about which
 * instant `2026-12-04` means.
 */
export function dueAtIso(raw: string | Date | null | undefined): string | null {
  const due = normalizeDueDate(raw);
  return due === null ? null : due.toISOString();
}

/**
 * Builds the canonical machine-readable error document.
 *
 * @param message - User-facing diagnostic
 * @param extra - Command-specific fields (`remedy`, `valid_actions`, `matches`, …)
 * @returns `{ status: 'error', error: message, ...extra }`
 *
 * @remarks
 * Field order is not part of the contract; the required pair is `status` and
 * `error`. `code` is included when the producer knows the process exit code
 * (the entry point's fatal reporter does); handled refusals rely on the
 * process exit status instead. Extra fields are additive and never replace
 * `error`.
 */
export function errorEnvelope(message: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  // Required fields lead and are unoverridable: a command-specific field named
  // `error` or `status` is dropped rather than allowed to rewrite the contract.
  const safe = { ...extra };
  delete safe.error;
  delete safe.status;
  return { status: 'error', error: message, ...safe };
}

/**
 * no-session-unknown-topic rule (#42)
 *
 * @remarks
 * Reports session records whose `topic_id` references a topic that
 * does not exist in the vault. A session pointing at a missing topic
 * cannot be connected back to the learning graph — and the current
 * `session end` fallback has historically minted phantom `T-general`
 * sessions, which makes session memory less trustworthy.
 *
 * Severity is `warning` (issue #42: "can start as warning while
 * existing data may contain `T-general`"): the session is still a
 * valid historical record of studying SOMETHING; the missing link
 * is a data-quality gap, not corruption that blocks rebuilds.
 * `--strict` escalates it for CI use.
 *
 * `T-general` gets no exemption — the issue text says "T-general is
 * reported unless a real topic with that ID exists", which is
 * exactly the general rule applied to that ID; special-casing it
 * would hide the phantom-session bug the rule exists to surface.
 *
 * Scope guards (no double-reporting, no false positives):
 * - Sessions whose frontmatter failed to parse, lack `topic_id`, or
 *   fail the schema rule's shape checks are skipped — #41 owns those
 *   findings; judging a dangling reference against a garbage `topic_id`
 *   would be speculation.
 * - Drafts follow the same policy (issue: no explicit exemption).
 * - A vault with `readIncomplete` set reports nothing: the topic a session
 *   names may be exactly the note that failed to read, so a dangling reference
 *   would be speculation over a provisional scan. Then `read-failure` is the
 *   one finding that tells the learner their snapshot is incomplete (#548 A35,
 *   the same policy `valid-hot-memory` applies to its reference checks).
 */

import type { ValidationRule, ValidationIssue } from '../types';
import { isSessionSchemaClean } from './valid-session-schema';
import type { LoadedSession } from '../../storage/sessions';

/**
 * True when the session's topic reference is safe to judge.
 *
 * @remarks Requires BOTH a well-shaped `topic_id` (non-empty string —
 * missing/malformed is #41's finding) AND a schema-clean note: a
 * session failing any other #41 check (bad status, unparseable
 * timestamp, stem mismatch) has an unreliable view of its own data;
 * #42 skips it so #41's finding stands alone (no double-reporting).
 */
function isJudgable(session: LoadedSession): boolean {
  if (!isSessionSchemaClean(session)) return false;
  const topicId = session.frontmatter?.topic_id;
  return typeof topicId === 'string' && topicId.trim() !== '';
}

/**
 * Reports sessions referencing topic IDs that do not exist in the
 * vault.
 */
export const noSessionUnknownTopicRule: ValidationRule = {
  id: 'no-session-unknown-topic',
  description: 'Every session topic_id must reference an existing topic note',
  severity: 'warning',
  fixable: 'manual',
  run(context) {
    const issues: ValidationIssue[] = [];

    // A missing topic note is only evidence when the scan was complete; a
    // `readIncomplete` vault may have lost the very note this rule would blame.
    if (context.readIncomplete) return issues;

    const topicIds = new Set<string>(context.topics.map((topic) => topic.palee_id));

    for (const session of context.sessions) {
      if (!isJudgable(session)) continue; // #41 owns shape findings
      const topicId = (session.frontmatter?.topic_id as string).trim();

      if (topicIds.has(topicId)) continue;

      issues.push({
        ruleId: 'no-session-unknown-topic',
        severity: 'warning',
        message: `Session ${session.sessionId} references unknown topic ${topicId}`,
        file: session.path,
        sessionId: session.sessionId,
        topicId,
        details: { topicId },
      });
    }

    return issues;
  },
};

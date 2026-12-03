/**
 * `record-assessment` use-case: the four-pillar write core and plan-availability
 * diff behind `palee assess`. Pure — no OCC, fs, Commander, or process handling.
 * The CLI keeps `--pillar` argument parsing, the read-reread fingerprint check,
 * the atomic write, output formatting, and exit-code mapping.
 */

import {
  computeTopicMastery,
  normalizeScore,
  MASTERY_THRESHOLD,
  PILLAR_KEYS,
} from '../engine/mastery';
import { getReadyTopics, quarantineCyclicTopics } from '../engine/dependency';
import { TopicNode } from '../types';

/**
 * The four pillar flags, in the order they are printed and validated — the
 * engine's {@link PILLAR_KEYS} itself, not a local copy, so the write core and
 * the mastery formula can never disagree on which pillars exist (#565 P3-09).
 */
export const PILLARS = PILLAR_KEYS;

export type Pillar = (typeof PILLARS)[number];

/** Outcome of reading one stored pillar score: a value, or the refusal to explain. */
type ScoreRangeResult = { ok: true; value: number } | { ok: false; error: string };

/**
 * The single rejection message for an unusable stored score.
 *
 * @param flag - The pillar whose stored value is unusable
 * @param raw - The value exactly as it sits in the note
 * @returns The user-facing error, naming the flag that would replace it
 *
 * @remarks
 * Both failure branches in {@link readScoreRange} are the same sentence, so it is
 * built once (#548 A40). The remedy belongs in the message because the note is
 * the learner's: PALEE never guesses a replacement score.
 */
function storedScoreError(flag: string, raw: unknown): string {
  return (
    `Error: stored ${flag} score on this note is not a number between 0 and 1 ` +
    `(received ${JSON.stringify(raw)}). Pass --${flag} to set it, or repair the note with palee validate.`
  );
}

/**
 * Reads a pillar score already stored in a note, without clamping it. A stored
 * value outside `[0, 1]` is refused rather than silently clamped, because it
 * would otherwise feed a mastery contribution nobody entered and could open a
 * prerequisite gate.
 *
 * @param flag - The pillar being read
 * @param raw - The stored frontmatter value for that pillar
 * @returns `ok: true` with the normalized score, or `ok: false` with the refusal
 */
function readScoreRange(flag: string, raw: unknown): ScoreRangeResult {
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    return { ok: false, error: storedScoreError(flag, raw) };
  }
  const parsed = typeof raw === 'number' ? raw : Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    return { ok: false, error: storedScoreError(flag, raw) };
  }
  return { ok: true, value: normalizeScore(parsed) };
}

/**
 * Which topics `palee plan` would offer if `assessmentId` had the given mastery,
 * computed the way plan computes it: cyclic topics quarantined, prerequisites
 * checked over the acyclic subgraph.
 */
function readyTopicIds(topics: TopicNode[], assessmentId: string, mastery: number): Set<string> {
  const map = new Map<string, TopicNode>();
  for (const t of topics) {
    map.set(t.palee_id, t.palee_id === assessmentId ? { ...t, topic_mastery: mastery } : t);
  }
  const { acyclic } = quarantineCyclicTopics(map);
  return new Set(getReadyTopics(acyclic, MASTERY_THRESHOLD).map((t) => t.palee_id));
}

export interface AssessmentUpdate {
  /** Resolved pillar scores (given overrides merged over stored values). */
  scores: Record<Pillar, number>;
  /** Mastery before this assessment. */
  previousMastery: number;
  /** Mastery after this assessment. */
  topicMastery: number;
  /** Frontmatter fields to write back. */
  updates: Record<string, unknown>;
}

export type AssessmentResult =
  | { ok: true; value: AssessmentUpdate }
  | { ok: false; error: string };

/**
 * Compute the frontmatter update for an assessment. Explicitly supplied pillar
 * scores (`parsed`) replace stored values; a pillar not supplied is read from
 * the note, and an unusable stored value is surfaced as an error rather than
 * guessed at. Only supplied pillars are written back.
 */
export function buildAssessmentUpdate(
  frontmatter: Record<string, unknown>,
  parsed: Map<Pillar, number>,
  assessedAt: Date,
): AssessmentResult {
  const scores: Record<Pillar, number> = { conceptual: 0, practical: 0, debug: 0, feynman: 0 };
  for (const pillar of PILLARS) {
    if (parsed.has(pillar)) continue;
    const raw = frontmatter[pillar];
    if (raw === undefined || raw === null || raw === '') continue;
    const stored = readScoreRange(pillar, raw);
    if (!stored.ok) return { ok: false, error: stored.error };
    scores[pillar] = stored.value;
  }
  for (const [pillar, value] of parsed) {
    scores[pillar] = value;
  }

  const previousMastery = normalizeScore(frontmatter.topic_mastery);
  const topicMastery = computeTopicMastery(scores.conceptual, scores.practical, scores.debug, scores.feynman);

  const updates: Record<string, unknown> = {
    topic_mastery: topicMastery,
    assessed_at: assessedAt.toISOString(),
  };
  for (const [pillar, value] of parsed) {
    updates[pillar] = value;
  }

  return { ok: true, value: { scores, previousMastery, topicMastery, updates } };
}

export interface AvailabilityDiff {
  /** Ids newly offered by `palee plan` after the assessment (excluding the assessed topic). */
  unlocked: string[];
  /** Ids no longer offered after the assessment (excluding the assessed topic). */
  newlyBlocked: string[];
}

/**
 * How the assessed topic's new mastery changes what `palee plan` would offer.
 * The assessed topic itself is excluded from both lists: it dropping out of the
 * ready list once mastered is the point of the call, not a lockout.
 */
export function assessmentAvailabilityDiff(
  topics: TopicNode[],
  topicId: string,
  previousMastery: number,
  newMastery: number,
): AvailabilityDiff {
  const readyBefore = readyTopicIds(topics, topicId, previousMastery);
  const readyAfter = readyTopicIds(topics, topicId, newMastery);
  const others = (ids: Set<string>): string[] => [...ids].filter((id) => id !== topicId);
  const unlocked = others(readyAfter).filter((id) => !readyBefore.has(id));
  const newlyBlocked = others(readyBefore).filter((id) => !readyAfter.has(id));
  return { unlocked, newlyBlocked };
}


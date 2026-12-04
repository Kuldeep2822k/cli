import { loadConfig } from './config';
import { emitError, isJsonOutput, printEmptyVaultOnboarding, validateVaultPath } from './onboarding';
import { ExitCode, exitCodeFor } from './exit-codes';
import { sanitizeForDisplay } from './display-safety';
/**
 * Progress Command Handler
 * Shows learning progress summary
 */

import { loadTopicMetadata, type TopicMetadata } from '../storage';
import { MASTERY_THRESHOLD } from '../engine/mastery';
import { formatLocalDateOnly } from '../engine/sm2';
import { summarizeMastery } from '../application/mastery-summary';
import { normalizeScore } from '../scoring';
import { errorEnvelope, masteryFields } from './json-contract';
import { Difficulty, ProgressOptions } from '../types';
import { resolveTopicQuery } from './topic-query';



interface ProgressTopic {
  id: string;
  title: string;
  path: string;
  status: string;
  mastery: number;
  repetition: number;
  lapses: number;
  assessed_at: string | null;
  last_reviewed_at: string | null;
  difficulty: Difficulty;
}

/** Projects one loaded topic onto the fields `progress` reports. */
function toProgressTopic(t: TopicMetadata): ProgressTopic {
  return {
    id: t.palee_id,
    title: t.title,
    path: t.path,
    status: t.status ?? 'not_started',
    mastery: t.topic_mastery,
    repetition: t.repetition ?? 0,
    lapses: t.lapses ?? 0,
    assessed_at: t.assessed_at ?? null,
    last_reviewed_at: t.last_reviewed_at ?? null,
    difficulty: t.difficulty ?? 'intermediate',
  };
}

/**
 * A calendar-day spelling the vault accepts as a date: `YYYY-MM-DD` with a one- or
 * two-digit month and day, plus the optional trailing `Z`/`z` the `assessed_at`
 * validator allows on a date-only form (`2026-9-1Z`).
 *
 * @remarks
 * `isValidAssessedAt` reads the written components as the calendar truth for
 * exactly these shapes, so display must too: `new Date('2026-9-1Z')` is UTC
 * midnight, and formatting it in local time reports the previous day west of UTC.
 */
const CALENDAR_DAY = /^(\d{4})-(\d{1,2})-(\d{1,2})[Zz]?$/;

/**
 * Renders a stored date field as the learner's local calendar day.
 *
 * @remarks
 * A value already spelled as a calendar day is returned as one, zero-padded from
 * its written components and never round-tripped through `Date`: ISO date-only
 * strings read as UTC midnight, so re-formatting them would move the day back for
 * every learner west of UTC — the hazard `record-review` documents for the same
 * field. Only a timestamp shape, which is what `assess` writes into `assessed_at`,
 * is converted, and then through local getters, so it reports the day the learner
 * experienced rather than the UTC calendar day (#541). An unparseable value is
 * echoed unchanged, as it always was.
 */
function formatStoredDay(value: string): string {
  const day = CALENDAR_DAY.exec(value.trim());
  if (day !== null) {
    const [, year, month, dayOfMonth] = day;
    if (year !== undefined && month !== undefined && dayOfMonth !== undefined) {
      return `${year}-${month.padStart(2, '0')}-${dayOfMonth.padStart(2, '0')}`;
    }
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : formatLocalDateOnly(parsed);
}

/**
 * CLI command handler for displaying learning progress metrics and mastery.
 *
 * @param options - Progress options including `--tag`, `--difficulty`, and `--json`.
 * @returns Promise resolving when progress summary finishes.
 * @remarks Sets process.exitCode = 2 on missing/invalid vault path or a
 * missing/ambiguous `--topic`, and process.exitCode = 5 on unexpected exceptions.
 *
 * @example
 * ```typescript
 * await progressCommand({ json: true });
 * ```
 */
async function progressCommand(options: ProgressOptions = {}): Promise<void> {
  try {
    const config = loadConfig();
    const jsonMode = isJsonOutput(options);
    const vaultPath = validateVaultPath(config.vaultPath, { json: jsonMode });
    if (!vaultPath) return;

    // P3-06: `progress` never reads a note body, so it loads metadata only —
    // one bounded frontmatter read per note instead of a full-body read + hash.
    const loaded = loadTopicMetadata(vaultPath);

    if (loaded.length === 0 && !options.topic) {
      if (jsonMode) {
        console.log(JSON.stringify({
          active_topic_count: 0,
          archived_topic_count: 0,
          global_mastery: null,
          mastery_status: 'no_data',
          total_topics: 0,

          mastered: 0,
          learning: 0,
          new: 0,
          avg_mastery: 0,
          total_reviews: 0,
          total_repetitions: 0,
          total_lapses: 0,
          by_difficulty: {
            beginner: { total: 0, avg_mastery: 0 },
            intermediate: { total: 0, avg_mastery: 0 },
            advanced: { total: 0, avg_mastery: 0 },
          },
        }));
        return;
      }
      console.log('=== Learning Progress ===\n');
      printEmptyVaultOnboarding();
      return;
    }


    if (options.topic) {
      const resolution = resolveTopicQuery(loaded, options.topic);

      if (resolution.kind === 'none') {
        if (jsonMode) {
          console.error(JSON.stringify(errorEnvelope(`Topic not found: ${options.topic}`)));
        } else {
          console.error(`Error: Topic not found: ${options.topic}`);
        }
        process.exitCode = ExitCode.Usage;
        return;
      }

      // Reading the wrong topic's progress is worse than refusing: `assess` and
      // `review` already stop on an ambiguous query, and `progress` used to
      // report whichever substring hit came first in load order.
      if (resolution.kind === 'ambiguous') {
        if (jsonMode) {
          console.error(JSON.stringify(errorEnvelope(`Multiple topics match: ${options.topic}`, {
            matches: resolution.candidates.map((c) => c.palee_id),
          })));
        } else {
          console.error(`Error: Multiple topics match "${options.topic}":`);
          for (const c of resolution.candidates) {
            console.error(`  - ${sanitizeForDisplay(c.palee_id)}: ${sanitizeForDisplay(c.title)}`);
          }
          console.error('Please provide a more specific query.');
        }
        process.exitCode = ExitCode.Usage;
        return;
      }

      const match = toProgressTopic(resolution.topic);
      if (jsonMode) {
        console.log(JSON.stringify({
          id: match.id,
          title: match.title,
          path: match.path,
          ...masteryFields(match.mastery),
          difficulty: match.difficulty,
          repetition: match.repetition,
          lapses: match.lapses,
          assessed_at: match.assessed_at,
          last_reviewed_at: match.last_reviewed_at,
        }));
        return;
      }

      console.log(`Progress for: ${sanitizeForDisplay(match.title)}`);
      console.log(`ID: ${sanitizeForDisplay(match.id)}`);
      console.log(`Path: ${sanitizeForDisplay(String(match.path ?? ''))}`);
      console.log();
      console.log(`Mastery: ${(match.mastery * 100).toFixed(1)}%`);
      console.log(`Difficulty: ${match.difficulty}`);
      console.log(`Repetitions: ${match.repetition}`);
      console.log(`Lapses: ${match.lapses}`);
      if (match.assessed_at != null) {
        console.log(`Last Assessed: ${formatStoredDay(match.assessed_at)}`);
      }
      if (match.last_reviewed_at != null) {
        console.log(`Last Reviewed: ${formatStoredDay(match.last_reviewed_at)}`);
      }
    } else {
      // Only the aggregate path needs every topic projected; the `--topic` branch
      // above reports a single resolved topic and never touches this array.
      const topics: ProgressTopic[] = loaded.map(toProgressTopic);
      const activeTopics = topics.filter(t => t.status !== 'archived');
      const archivedTopics = topics.filter(t => t.status === 'archived');

      const total = topics.length;
      const activeCount = activeTopics.length;
      const { mastered, learning, new: newTopics } = summarizeMastery(activeTopics.map(t => t.mastery));

      const totalReps = activeTopics.reduce((sum, t) => sum + t.repetition, 0);
      const totalLapses = activeTopics.reduce((sum, t) => sum + t.lapses, 0);

      const rawMastery = activeCount > 0
        ? activeTopics.reduce((sum, t) => sum + t.mastery, 0) / activeCount
        : null;

      const globalMastery = rawMastery === null
        ? null
        // The shared clamp/round implementation (WS4-008): the reported
        // average, the stored value and the computed mastery agree by
        // construction, not by three copies of the same arithmetic.
        : normalizeScore(rawMastery);

      const masteryStatus: 'no_data' | 'learning' | 'mastered' = globalMastery === null
        ? 'no_data'
        : globalMastery >= MASTERY_THRESHOLD
          ? 'mastered'
          : 'learning';


      // Concrete object type (not `Record<string, …>`) so the difficulty keys
      // used below are statically known to exist.
      const byDifficulty: { beginner: ProgressTopic[]; intermediate: ProgressTopic[]; advanced: ProgressTopic[] } = {
        beginner: activeTopics.filter(t => t.difficulty === 'beginner'),
        intermediate: activeTopics.filter(t => t.difficulty === 'intermediate'),
        advanced: activeTopics.filter(t => t.difficulty === 'advanced'),
      };

      if (jsonMode) {
        console.log(JSON.stringify({
          active_topic_count: activeCount,
          archived_topic_count: archivedTopics.length,
          global_mastery: globalMastery,
          mastery_status: masteryStatus,
          total_topics: total,
          mastered,
          learning,
          new: newTopics,
          avg_mastery: globalMastery ?? 0,
          // #442 (bug 4): this figure is Σ `repetition`, not a count of review
          // events — a failed review resets `repetition` to 0 and vanishes from it.
          // The value is honest; the old `Total Reviews` name overclaimed. The
          // `total_reviews` key stays for existing --json consumers, with the
          // accurate `total_repetitions` added alongside.
          total_reviews: totalReps,
          total_repetitions: totalReps,
          total_lapses: totalLapses,
          by_difficulty: {
            beginner: {
              total: byDifficulty.beginner.length,
              avg_mastery: byDifficulty.beginner.length > 0
                ? normalizeScore(byDifficulty.beginner.reduce((s, t) => s + t.mastery, 0) / byDifficulty.beginner.length)
                : 0,
            },
            intermediate: {
              total: byDifficulty.intermediate.length,
              avg_mastery: byDifficulty.intermediate.length > 0
                ? normalizeScore(byDifficulty.intermediate.reduce((s, t) => s + t.mastery, 0) / byDifficulty.intermediate.length)
                : 0,
            },
            advanced: {
              total: byDifficulty.advanced.length,
              avg_mastery: byDifficulty.advanced.length > 0
                ? normalizeScore(byDifficulty.advanced.reduce((s, t) => s + t.mastery, 0) / byDifficulty.advanced.length)
                : 0,
            },
          },
        }));
        return;
      }

      console.log('=== Learning Progress ===\n');
      console.log(`Active Topics: ${activeCount}${archivedTopics.length > 0 ? ` (${archivedTopics.length} archived)` : ''}`);
      console.log(`  Mastered (≥${Math.round(MASTERY_THRESHOLD * 100)}%): ${mastered} (${(activeCount > 0 ? (mastered / activeCount) * 100 : 0).toFixed(1)}%)`);
      console.log(`  Learning: ${learning} (${(activeCount > 0 ? (learning / activeCount) * 100 : 0).toFixed(1)}%)`);
      console.log(`  New: ${newTopics} (${(activeCount > 0 ? (newTopics / activeCount) * 100 : 0).toFixed(1)}%)`);
      console.log();
      if (globalMastery !== null) {
        console.log(`Average Mastery: ${(globalMastery * 100).toFixed(1)}% (${masteryStatus})`);
      } else {
        console.log(`Average Mastery: No data (${masteryStatus})`);
      }
      console.log(`Total Repetitions: ${totalReps}`);
      console.log(`Total Lapses: ${totalLapses}`);
      console.log();

      console.log('By Difficulty:');
      for (const [level, list] of Object.entries(byDifficulty)) {
        if (list.length > 0) {
          const avgMast = list.reduce((s, t) => s + t.mastery, 0) / list.length;
          console.log(`  ${level}: ${list.length} topics, avg mastery ${(avgMast * 100).toFixed(1)}%`);
        }
      }
    }


    return;

  } catch (e: unknown) {
    // #325: `--json` / PALEE_JSON gets the same `{ error }` stderr payload as
    // the exit-2 vault path; the exit code is unchanged.
    emitError(e, options);
    process.exitCode = exitCodeFor(e);
    return;
  }
}

export { progressCommand };
export default progressCommand;

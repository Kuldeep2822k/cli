import { loadConfig } from './config';
import { emitError, isJsonOutput, printEmptyVaultOnboarding, validateVaultPath } from './onboarding';
import {  sanitizeForDisplay , stringifyMachineOutput } from './display-safety';
import { exitCodeFor } from './exit-codes';
/**
 * Plan Command Handler
 * Shows learning plan for the day
 */

import { loadTopicMetadata } from '../storage';
import { getReadyTopics, quarantineCyclicTopics } from '../engine/dependency';
import { MASTERY_THRESHOLD } from '../engine/mastery';
import { compareDue, normalizeDueDate, partitionDue } from '../application/due-topics';
import { findPrerequisiteBlocked } from '../application/get-next-topics';
import { summarizeMastery } from '../application/mastery-summary';
import { Difficulty, PlanOptions, TopicNode } from '../types';





interface PlanTopic extends TopicNode {
  title: string;
  path: string;
  due_at: Date | null;
  repetition: number;
  difficulty: Difficulty;
}

/**
 * CLI command handler for displaying the daily learning plan.
 *
 * @param options - Plan command options including `--json`.
 * @returns Promise resolving when plan output finishes.
 * @remarks Sets process.exitCode = 2 on missing/invalid vault path or invalid options,
 * and process.exitCode = 5 on unexpected exceptions.
 *
 * @example
 * ```typescript
 * await planCommand({ json: true });
 * ```
 */
async function planCommand(options: PlanOptions = {}): Promise<void> {
  try {
    const config = loadConfig();
    const jsonMode = isJsonOutput(options);
    const vaultPath = validateVaultPath(config.vaultPath, { json: jsonMode });
    if (!vaultPath) return;

    // P3-06: `plan` never reads a note body, so it loads metadata only — one
    // bounded frontmatter read per note instead of a full-body read + hash.
    const loaded = loadTopicMetadata(vaultPath);
    const topics = new Map<string, PlanTopic>();
    const now = new Date();

    for (const t of loaded) {
      // `exactOptionalPropertyTypes` rejects explicit `undefined` for the
      // optional fields, so only present values are assigned; the engine reads
      // a missing `depends_on` the same as `undefined` (`?? []`).
      topics.set(t.palee_id, {
        palee_id: t.palee_id,
        title: t.title,
        path: t.path,
        topic_mastery: t.topic_mastery,
        ...(t.status !== undefined ? { status: t.status } : {}),
        ...(t.depends_on !== undefined ? { depends_on: t.depends_on } : {}),
        ...(t.depends_on_source !== undefined ? { depends_on_source: t.depends_on_source } : {}),
        due_at: normalizeDueDate(t.due_at),
        repetition: t.repetition ?? 0,
        difficulty: t.difficulty ?? 'intermediate',
      });
    }

    // Archived topics are excluded from every derived plan figure (BUG-002),
    // matching `palee progress`. `total_topics` still counts all loaded notes.
    // The archived nodes stay in the graph itself: an archived prerequisite
    // that is already mastered must keep satisfying its dependents, whereas
    // dropping it would make `areDependenciesSatisfied` read it as a *missing*
    // dependency and silently hide ready topics.
    const activeTopics = Array.from(topics.values()).filter(t => t.status !== 'archived');
    const archivedCount = topics.size - activeTopics.length;

    // Quarantine the graph once per run (#565 P2-08): the prerequisite gate
    // consumes the acyclic subgraph and the sections below consume the cycle
    // list, and both used to rebuild adjacency and re-run Tarjan on their own.
    // Cycle enumeration is the most expensive pass in this command.
    const quarantined = quarantineCyclicTopics(topics);

    // The one prerequisite gate, shared with `next` and `dashboard` through the
    // `get-next-topics` use-case: a topic is blocked when it is active, not yet
    // mastered, and holds a prerequisite below `MASTERY_THRESHOLD` (or a
    // dangling one). It is computed over the full graph — archived nodes
    // included, so a mastered archived prereq keeps satisfying its dependents —
    // and drives BOTH sections below, which is what keeps a blocked note out of
    // "Reviews Due" (#306) instead of listing it twice.
    const blockedGate = findPrerequisiteBlocked(
      Array.from(topics.values()),
      MASTERY_THRESHOLD,
      quarantined.acyclic
    );

    // `next`/`plan` treat a never-scheduled topic as actionable now, so the due
    // list is both elapsed reviews and never-reviewed topics (see partitionDue),
    // minus the gated ones above.
    const { dueReviews, neverReviewed } = partitionDue(activeTopics, now, t => t.due_at);
    const dueTopics: PlanTopic[] = [...neverReviewed, ...dueReviews]
      .filter(t => !blockedGate.has(t.palee_id));

    if (topics.size === 0) {
      if (jsonMode) {
        console.log(stringifyMachineOutput({
          total_topics: 0,
          active_topic_count: 0,
          archived_topic_count: 0,
          reviews_due: [],
          ready_to_learn: [],
          quarantined_cycles: [],
          quarantined_cycles_truncated: false,
          blocked: [],
          counts: {
            due: 0,
            ready: 0,
            blocked: 0,
            quarantined: 0,
            mastered: 0,
            learning: 0,
            new: 0,
          },
        }));
        return;
      }
      console.log('=== Today\'s Learning Plan ===\n');
      printEmptyVaultOnboarding();
      return;
    }

    // Quarantine cyclic components before computing readiness (#79): topics on
    // or downstream of a dependency cycle have undefined learning order, so the
    // ready-to-learn list is computed over the acyclic subgraph only. Reviews
    // due (SM-2 state) stay on the full map — a quarantined topic's review
    // schedule is still real.
    const { acyclic: acyclicTopics, cycles: quarantinedCycles, truncated: cyclesTruncated } = quarantined;

    // Quarantine counter covers learnable topics only (BUG-002).
    const quarantinedActiveCount = activeTopics.filter(t => !acyclicTopics.has(t.palee_id)).length;

    // Get ready to learn (deps satisfied, not mastered) — acyclic components only
    const readyTopics = getReadyTopics(acyclicTopics, MASTERY_THRESHOLD) as PlanTopic[];

    const diffOrder: Record<string, number> = { beginner: 0, intermediate: 1, advanced: 2 };
    const sortedDue = dueTopics.slice().sort((a, b) => compareDue(a.due_at, b.due_at));
    const sortedReady = readyTopics.slice().sort((a, b) => {
      return (diffOrder[a.difficulty] ?? 1) - (diffOrder[b.difficulty] ?? 1);
    });

    const { mastered: masteredCount, learning: learningCount, new: newCount } =
      summarizeMastery(activeTopics.map(t => t.topic_mastery));

    // A topic whose prerequisites are unmet is simply absent from the ready
    // list, which is indistinguishable from "nothing left to study" — and when
    // the prerequisite id no longer resolves, no amount of reviewing will ever
    // make it appear. Name the blocker and what would clear it. The set comes
    // from the same gate that trimmed "Reviews Due" above, so a blocked note is
    // reported exactly once, here (#306).
    const blocked = Array.from(blockedGate.values()).map((t) => ({
      id: t.id,
      title: t.title,
      waiting_on: t.waiting_on,
    }));

    if (jsonMode) {
      console.log(stringifyMachineOutput({
        total_topics: topics.size,
        active_topic_count: activeTopics.length,
        archived_topic_count: archivedCount,
        reviews_due: sortedDue.map(t => ({
          id: t.palee_id,
          title: t.title,
          path: t.path,
          due_at: t.due_at ? t.due_at.toISOString() : null,
          repetition: t.repetition,
          difficulty: t.difficulty,
        })),
        ready_to_learn: sortedReady.map(t => ({
          id: t.palee_id,
          title: t.title,
          path: t.path,
          topic_mastery: t.topic_mastery,
          difficulty: t.difficulty,
        })),
        quarantined_cycles: quarantinedCycles,
        quarantined_cycles_truncated: cyclesTruncated,
        blocked,
        counts: {
          due: dueTopics.length,
          ready: readyTopics.length,
          blocked: blocked.length,
          // `topics.size - acyclicTopics.size` would count an archived topic
          // sitting on a cycle; BUG-002 is that archived notes are reported as
          // if they were still study material, so the quarantined tally reads off
          // the active set like every other number in this payload.
          quarantined: quarantinedActiveCount,
          mastered: masteredCount,
          learning: learningCount,
          new: newCount,
        },
      }));
      return;
    }

    console.log('=== Today\'s Learning Plan ===\n');

    // Section 0: Quarantined dependency cycles (ready list excludes them)
    if (quarantinedCycles.length > 0) {
      console.log(`Quarantined Cycles: ${quarantinedCycles.length}${cyclesTruncated ? ' (truncated — more cycles exist)' : ''}`);
      for (const cycle of quarantinedCycles) {
        console.log(`  ⚠ Dependency cycle quarantined: ${sanitizeForDisplay(cycle.join(' → '))}`);
      }
      console.log('  Topics on these cycles (and their dependents) are excluded from Ready to Learn.');
      console.log();
    }

    // Section 1: Due for review
    console.log(`Reviews Due: ${dueTopics.length}`);
    if (dueTopics.length > 0) {
      for (const topic of sortedDue.slice(0, 5)) {
        const dueStr = topic.due_at
          ? topic.due_at.toISOString().split('T')[0]
          : 'Never reviewed';
        console.log(`  • ${sanitizeForDisplay(topic.title)} (${sanitizeForDisplay(topic.palee_id)}) - Due: ${dueStr}`);
      }

      if (sortedDue.length > 5) {
        console.log(`  ... and ${sortedDue.length - 5} more`);
      }
    }
    console.log();

    // Section 2: Ready to learn
    console.log(`Ready to Learn: ${readyTopics.length}`);
    if (readyTopics.length > 0) {
      for (const topic of sortedReady.slice(0, 5)) {
        console.log(`  • ${sanitizeForDisplay(topic.title)} (${sanitizeForDisplay(topic.palee_id)}) - ${topic.difficulty}`);
      }

      if (sortedReady.length > 5) {
        console.log(`  ... and ${sortedReady.length - 5} more`);
      }
    }
    console.log();

    // Section 3: Blocked by prerequisites — the topics absent from the list
    // above, and why.
    if (blocked.length > 0) {
      console.log(`Blocked by prerequisites: ${blocked.length}`);
      for (const item of blocked.slice(0, 5)) {
        console.log(`  • ${sanitizeForDisplay(item.title)} (${sanitizeForDisplay(item.id)}) — waiting on ${sanitizeForDisplay(item.waiting_on.join('; '))}`);
      }

      if (blocked.length > 5) {
        console.log(`  ... and ${blocked.length - 5} more`);
      }
      console.log();
    }

    // Section 4: Summary stats — active topics only, archived called out
    // separately (BUG-002), mirroring `palee progress`.
    console.log('Progress Summary:');
    console.log(`  Total Topics: ${activeTopics.length}${archivedCount > 0 ? ` (${archivedCount} archived)` : ''}`);
    console.log(`  Mastered (≥${Math.round(MASTERY_THRESHOLD * 100)}%): ${masteredCount}`);
    console.log(`  Learning: ${learningCount}`);
    console.log(`  New: ${newCount}`);

    return;

  } catch (e: unknown) {
    // #325: `--json` / PALEE_JSON gets the same `{ error }` stderr payload as
    // the exit-2 vault path; the exit code is unchanged.
    emitError(e, options);
    process.exitCode = exitCodeFor(e);
    return;
  }
}

export { planCommand };
export default planCommand;

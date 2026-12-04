/**
 * Validate Command Handler
 * Validates vault integrity
 */

import { loadConfig } from './config';
import { emitError, isJsonOutput, validateVaultPath } from './onboarding';
import { ExitCode, exitCodeFor } from './exit-codes';
import { ValidateOptions } from '../types';
import { collectVault, recollectAfterRepairs } from '../validation/collect-vault';
import { runRules } from '../validation/run-rules';
import { formatHuman, formatJson } from '../validation/format';
import { VALIDATION_RULES } from '../validation';
import { repairReviewFields } from '../validation/rules/valid-review-fields';
import { toJsonSafeValue } from '../diagnostic-value';
import { sanitizeForDisplay } from './display-safety';
import type { ValidationContext, ValidationIssue, ValidationRule } from '../validation/types';
import {
  updateFrontmatter,
  parseFrontmatter,
  computeFingerprint,
  atomicWrite,
  isConflictError,
  rebuildHotAndIndex,
} from '../storage';
import type { LoadedTopic } from '../storage';
import { computeTopicMastery, PILLAR_KEYS } from '../engine/mastery';

/** One field-level repair performed by `--fix` (additive JSON report entry). */
interface Sm2RepairEntry {
  topic_id: string;
  file: string;
  field: string;
  from: unknown;
  to: unknown;
}

/**
 * One derived-projection rebuild performed by `--fix` (additive JSON report
 * entry).
 *
 * @remarks
 * Separate from {@link Sm2RepairEntry} because a rebuild has no owning topic
 * and no single field: `.palee/hot.md` and `.palee/index.md` are wholesale
 * projections of the canonical session notes, so the repair is the rebuild
 * itself (`field`-shaped entries would have to invent a before/after value
 * that no such repair has).
 */
interface DerivedViewRepairEntry {
  /** Relative vault path of the rebuilt derived projection */
  derived_view: string;
  /** Machine-readable name of the repair that ran */
  repair: 'rebuild_from_canonical_sessions';
  /** Rule ids whose findings this rebuild addressed */
  rules: string[];
}

/** Any repair performed by `--fix`, as reported in `repairs[]`. */
type RepairEntry = Sm2RepairEntry | DerivedViewRepairEntry;

/** The repair implementations `--fix` can execute. */
type RepairerId = 'rebuild_derived_views' | 'recompute_topic_mastery' | 'reset_review_fields';

/**
 * Implemented repairs keyed by the rule id whose findings they clear.
 *
 * @remarks
 * This table is the capability side of the dispatch; the rule's own `fixable`
 * metadata is the permission side (see {@link planRepairs}). A rule listed
 * here is only ever repaired when its metadata admits it — so adding a repair
 * implementation can never, on its own, start mutating a vault entity the
 * rule contract says is a human decision (#323).
 */
const REPAIRERS: Readonly<Record<string, RepairerId | undefined>> = {
  // Derived views: both rules are findings about the same rebuildable
  // projections, and `rebuildHotAndIndex` regenerates both in one pass.
  'valid-session-index': 'rebuild_derived_views',
  'valid-hot-memory': 'rebuild_derived_views',
  'valid-topic-mastery': 'recompute_topic_mastery',
  // `'manual'` in the metadata, admitted through EXPLICIT_MANUAL_REPAIRS below.
  'valid-review-fields': 'reset_review_fields',
};

/**
 * `'manual'` findings `--fix` repairs anyway, as an explicitly listed
 * best-effort reset.
 *
 * @remarks
 * `valid-review-fields` has always been offered by `--fix` (BUG-003) while
 * staying declared `fixable: 'manual'`: resetting an `ease_factor` of 1.3
 * after dozens of lapses back to the adopt default of 2.5 throws away real
 * scheduling history, which is a human call about study data, not a
 * data-loss-free rebuild. Rather than relabel the metadata — 14 assertions
 * across `test/validation-*.test.ts` pin the declared values, so a relabel is
 * a contract change — the engine lists the exception where the exception is.
 */
const EXPLICIT_MANUAL_REPAIRS: readonly string[] = ['valid-review-fields'];

/** Derived projections rebuilt by the `rebuild_derived_views` repair. */
const DERIVED_VIEW_LABELS = ['.palee/hot.md', '.palee/index.md'];

/**
 * Assessment pillar fields, in `computeTopicMastery`'s argument order — the
 * engine's `PILLAR_KEYS` itself, not a local copy, so the repair recomputes
 * over exactly the pillars the mastery engine reads (#565 P3-09).
 */
const MASTERY_PILLARS = PILLAR_KEYS;

/**
 * Which repairs a `--fix` pass may run, resolved from rule metadata.
 */
interface RepairPlan {
  /** Rule ids to repair, bucketed by the repair that clears them, in catalog order */
  steps: Map<RepairerId, string[]>;
  /** Rule ids whose metadata declares a safe repair the engine cannot serve */
  unservable: string[];
}

/**
 * Resolves the `--fix` repair set by dispatching off each rule's own
 * `fixable` metadata (#323).
 *
 * @param rules - Rule catalog whose metadata drives the dispatch
 * @param issues - Findings from a run over the same catalog
 * @returns Repair steps bucketed by implementation, plus declared-safe rules
 * with no implemented repair
 * @remarks
 * A rule joins the pass only when its metadata admits it: `fixable: 'safe'`
 * with an implemented repair, or `fixable: 'manual'` plus an entry in
 * {@link EXPLICIT_MANUAL_REPAIRS}. `fixable: false` and unlisted `'manual'`
 * rules are never repaired, whatever else the engine can do.
 */
function planRepairs(rules: ValidationRule[], issues: ValidationIssue[]): RepairPlan {
  const reported = new Set(issues.map((issue) => issue.ruleId));
  const steps = new Map<RepairerId, string[]>();
  const unservable: string[] = [];

  const admit = (repairer: RepairerId, ruleId: string): void => {
    const existing = steps.get(repairer);
    if (existing) {
      existing.push(ruleId);
    } else {
      steps.set(repairer, [ruleId]);
    }
  };

  for (const rule of rules) {
    if (!reported.has(rule.id)) continue;
    const repairer = REPAIRERS[rule.id];

    if (rule.fixable === 'safe') {
      // Metadata promises a loss-free repair; a missing implementation is a
      // gap in the engine, not a reason to say nothing (#323's root cause).
      if (repairer) admit(repairer, rule.id);
      else unservable.push(rule.id);
      continue;
    }

    if (repairer && EXPLICIT_MANUAL_REPAIRS.includes(rule.id)) {
      admit(repairer, rule.id);
    }
  }

  return { steps, unservable };
}

/**
 * True for a field-level repair entry (as opposed to a derived-view rebuild).
 *
 * @param entry - Repair entry to classify
 * @returns Whether the entry carries `topic_id`/`field`/`from`/`to`
 */
function isFieldRepair(entry: RepairEntry): entry is Sm2RepairEntry {
  return 'field' in entry;
}

/**
 * Renders one repair entry in the CLI's plain console style.
 *
 * @param entry - Repair entry to render
 * @returns Single-line `✓` summary
 */
function formatRepair(entry: RepairEntry): string {
  if (isFieldRepair(entry)) {
    return `✓ Repaired ${entry.topic_id}: ${entry.field} ${JSON.stringify(entry.from)} -> ${JSON.stringify(entry.to)} (${entry.file})`;
  }
  return `✓ Repaired derived view ${entry.derived_view}: rebuilt from canonical sessions (${entry.rules.join(', ')})`;
}

/**
 * Records a repaired note in both places the rest of the pass reads it.
 *
 * @param topic - Topic whose note was just rewritten
 * @param updatedContent - The bytes that were written
 * @param written - Pass-wide map of absolute path → written bytes
 *
 * @remarks
 * Two consumers need the post-write state and neither may re-read it: a later
 * repair step over the same `context.topics` snapshot (a review-field reset that
 * must see the mastery value just written), and the report re-validation, which
 * re-reads only the paths in `written` instead of the whole vault (WS7-003).
 * The frontmatter is re-parsed from the written bytes rather than patched field
 * by field, so what a downstream rule sees is exactly what `parseFrontmatter`
 * would produce from the file.
 */
function recordRepairedTopic(
  topic: LoadedTopic,
  updatedContent: string,
  written: Map<string, string>
): void {
  topic.content = updatedContent;
  const { frontmatter } = parseFrontmatter(updatedContent);
  if (frontmatter) topic.frontmatter = frontmatter;
  written.set(topic.filePath, updatedContent);
}

/**
 * Repairs `valid-review-fields` corruption in collected topics by resetting
 * each invalid field to its adopt default.
 *
 * @remarks
 * Writes go through `updateFrontmatter` + `atomicWrite` with OCC
 * fingerprinting, mirroring `palee review`; a concurrent modification on one
 * note is skipped (reported as a conflict) while the remaining notes are
 * still repaired.
 *
 * @param vaultPath - Resolved vault root
 * @param topics - Collected topics (raw frontmatter available)
 * @param issues - Validation issues from the same collection pass
 * @param written - Pass-wide map of absolute path → bytes this pass wrote
 * @returns Per-field repair entries and OCC conflict messages
 */
async function applyReviewFieldRepairs(
  vaultPath: string,
  topics: LoadedTopic[],
  issues: ValidationIssue[],
  written: Map<string, string>
): Promise<{ repairs: RepairEntry[]; conflicts: string[] }> {
  const corruptTopicIds = new Set(
    issues
      .filter((issue) => issue.ruleId === 'valid-review-fields')
      .map((issue) => issue.topicId)
  );
  const repairs: RepairEntry[] = [];
  const conflicts: string[] = [];

  for (const topic of topics) {
    if (!corruptTopicIds.has(topic.palee_id)) continue;
    const fixes = repairReviewFields(topic.frontmatter);
    if (!fixes) continue;
    try {
      const updatedContent = updateFrontmatter(topic.content, fixes);
      await atomicWrite(vaultPath, topic.filePath, updatedContent, computeFingerprint(topic.content));
      for (const [field, to] of Object.entries(fixes)) {
        repairs.push({
          topic_id: topic.palee_id,
          file: topic.path,
          field,
          from: toJsonSafeValue(topic.frontmatter[field]),
          to,
        });
      }
      // After the report rows: `from` must read the pre-repair frontmatter, and
      // recording the write replaces it.
      recordRepairedTopic(topic, updatedContent, written);
    } catch (e: unknown) {
      if (isConflictError(e)) {
        // Machine output keeps the stored bytes; the human printer sanitises.
        conflicts.push(`${topic.path}: ${(e as Error).message}`);
        continue;
      }
      throw e;
    }
  }

  return { repairs, conflicts };
}

/**
 * Restores drifted stored `topic_mastery` to the value the engine derives from
 * the note's own assessment pillars.
 *
 * @remarks
 * The repair recomputes through `computeTopicMastery` — the single writer of
 * mastery (`src/engine/mastery.ts`) — instead of copying a number out of the
 * finding, so a repaired note carries exactly what an `adopt`/`review` write
 * would have produced. Only topics the rule actually flagged are repaired;
 * the rule skips any topic with an absent pillar (absent = "no data", per
 * #277/#300), so by the time a topic reaches this loop all four pillars are
 * present and shaped — no zero-fill needed.
 *
 * Writes take the same `updateFrontmatter` + `atomicWrite` OCC path as the
 * review-field repair: a note modified since collection conflicts, is reported,
 * and stays untouched.
 *
 * @param vaultPath - Resolved vault root
 * @param topics - Collected topics (raw frontmatter and content available)
 * @param issues - Validation issues from the same collection pass
 * @returns Per-field repair entries and OCC conflict messages
 */
async function applyMasteryRepairs(
  vaultPath: string,
  topics: LoadedTopic[],
  issues: ValidationIssue[],
  written: Map<string, string>
): Promise<{ repairs: RepairEntry[]; conflicts: string[] }> {
  const driftedTopicIds = new Set(
    issues
      .filter((issue) => issue.ruleId === 'valid-topic-mastery')
      .map((issue) => issue.topicId)
  );
  const repairs: RepairEntry[] = [];
  const conflicts: string[] = [];

  for (const topic of topics) {
    if (!driftedTopicIds.has(topic.palee_id)) continue;

    // The rule only flags topics where all four pillars are present and
    // shaped, so these are guaranteed to all be finite numbers.
    const pillars = MASTERY_PILLARS.map((field) => {
      const value = topic.frontmatter[field];
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
        ? value
        : 0;
    });
    const expected = computeTopicMastery(pillars[0], pillars[1], pillars[2], pillars[3]);

    const stored: unknown = topic.frontmatter.topic_mastery;
    if (stored === expected) continue;

    try {
      const updatedContent = updateFrontmatter(topic.content, { topic_mastery: expected });
      await atomicWrite(vaultPath, topic.filePath, updatedContent, computeFingerprint(topic.content));
      // A later repair pass (reset_review_fields) over this same snapshot must
      // see the bytes we just wrote: otherwise it rebuilds from the pre-mastery
      // content and its OCC fingerprint no longer matches disk, so the note is
      // left half-fixed with a spurious conflict in a single --fix run (#323).
      recordRepairedTopic(topic, updatedContent, written);
      repairs.push({
        topic_id: topic.palee_id,
        file: topic.path,
        field: 'topic_mastery',
        from: toJsonSafeValue(stored ?? null),
        to: expected,
      });
    } catch (e: unknown) {
      if (isConflictError(e)) {
        // Machine output keeps the stored bytes; the human printer sanitises.
        conflicts.push(`${topic.path}: ${(e as Error).message}`);
        continue;
      }
      throw e;
    }
  }

  return { repairs, conflicts };
}

/**
 * Rebuilds the derived memory views (`.palee/hot.md`, `.palee/index.md`) from
 * the canonical session notes.
 *
 * @remarks
 * Delegates wholesale to `rebuildHotAndIndex`, the storage layer's own rebuild
 * entry point: it owns the session scan, the newest-session selection, the
 * word-cap truncation and — through `updateHotMemory`/`regenerateIndex` →
 * `atomicWrite` — the target `Lock` plus OCC fingerprint for both files. A
 * second writer here would be a second copy of that policy to fall out of sync.
 *
 * Refusals, both reported through the conflict channel rather than skipped:
 * - an incomplete snapshot (`readIncomplete`): a session note that could not
 *   be read is missing from the projection the rebuild would write, so the
 *   rebuild would bake a transient read failure into derived state;
 * - an OCC/lock conflict from the rebuild itself.
 *
 * @param vaultPath - Resolved vault root
 * @param context - Collection snapshot the findings were derived from
 * @param ruleIds - Memory rule ids whose findings motivated the rebuild
 * @returns Rebuild entries and conflict messages
 */
async function applyDerivedViewRebuild(
  vaultPath: string,
  context: ValidationContext,
  ruleIds: string[]
): Promise<{ repairs: RepairEntry[]; conflicts: string[]; rebuilt: boolean }> {
  const label = DERIVED_VIEW_LABELS.join(' + ');

  if (context.readIncomplete) {
    return {
      repairs: [],
      conflicts: [
        `${label}: rebuild skipped — the vault snapshot is incomplete (a note could not be read), so the canonical sessions are not a safe basis for a rebuild`
      ],
      rebuilt: false,
    };
  }

  try {
    await rebuildHotAndIndex(vaultPath);
  } catch (e: unknown) {
    if (isConflictError(e)) {
      return { repairs: [], conflicts: [`${label}: ${(e as Error).message}`], rebuilt: false };
    }
    throw e;
  }

  const repairs: RepairEntry[] = DERIVED_VIEW_LABELS.map((derivedView) => ({
    derived_view: derivedView,
    repair: 'rebuild_from_canonical_sessions' as const,
    rules: ruleIds,
  }));
  return { repairs, conflicts: [], rebuilt: true };
}

/**
 * The outcome of one `--fix` repair pass.
 *
 * @remarks
 * `written` and `derivedViewsRebuilt` are what the report re-validation needs
 * (WS7-003): the first snapshot stays authoritative for every note the pass did
 * not touch, so the report re-reads only what changed. They are separate from
 * `repairs` because a repair entry is a report row, while these describe the
 * filesystem state change the rows caused.
 */
interface RepairPassResult {
  repairs: RepairEntry[];
  conflicts: string[];
  /** Absolute path → bytes for every note the pass wrote */
  written: Map<string, string>;
  /** Whether the pass regenerated `.palee/hot.md` and `.palee/index.md` */
  derivedViewsRebuilt: boolean;
}

/**
 * Runs the `--fix` repair pass over one collection snapshot.
 *
 * @param vaultPath - Resolved vault root
 * @param context - Collected vault state the findings came from
 * @param issues - Findings from `runRules(context, rules)`
 * @param rules - Rule catalog whose `fixable` metadata authorizes each repair
 * @returns Every repair entry and conflict message from the pass, plus what the
 * pass wrote
 * @remarks
 * Steps run in a fixed order — rebuild, recompute, then field resets — and the
 * derived-view rebuild runs at most once per pass even though two rules
 * (`valid-session-index`, `valid-hot-memory`) route to it, because one
 * `rebuildHotAndIndex` restores both projections. A conflict inside one step
 * never aborts the others, matching the per-note isolation the review-field
 * repair has always had.
 */
async function applyFixes(
  vaultPath: string,
  context: ValidationContext,
  issues: ValidationIssue[],
  rules: ValidationRule[]
): Promise<RepairPassResult> {
  const { steps, unservable } = planRepairs(rules, issues);
  const repairs: RepairEntry[] = [];
  const conflicts: string[] = [];
  const written = new Map<string, string>();
  let derivedViewsRebuilt = false;

  for (const ruleId of unservable) {
    conflicts.push(
      `${ruleId}: metadata declares this finding fixable 'safe', but no repair is implemented — resolve it manually`
    );
  }

  const merge = (result: { repairs: RepairEntry[]; conflicts: string[] }): void => {
    repairs.push(...result.repairs);
    conflicts.push(...result.conflicts);
  };

  const memoryRuleIds = steps.get('rebuild_derived_views') ?? [];
  if (memoryRuleIds.length > 0) {
    const derived = await applyDerivedViewRebuild(vaultPath, context, memoryRuleIds);
    derivedViewsRebuilt = derived.rebuilt;
    merge(derived);
  }
  if ((steps.get('recompute_topic_mastery') ?? []).length > 0) {
    merge(await applyMasteryRepairs(vaultPath, context.topics, issues, written));
  }
  if ((steps.get('reset_review_fields') ?? []).length > 0) {
    merge(await applyReviewFieldRepairs(vaultPath, context.topics, issues, written));
  }

  return { repairs, conflicts, written, derivedViewsRebuilt };
}

/**
 * CLI command handler for validating vault integrity, schema compliance, and dependency cycles.
 *
 * @param options - Validate options including `--json`, `--fix`, and `--strict`.
 * @returns Promise resolving when validation completes.
 * @remarks Sets process.exitCode = 2 on missing/invalid vault path,
 * process.exitCode = 3 if validation errors remain after an optional `--fix`
 * pass (a note skipped due to an OCC conflict is still an error), and
 * process.exitCode = 5 on unexpected exceptions.
 * Warnings never gate the exit code unless `--strict` is passed
 * (adopted severity policy, #25). JSON mode reports `strict` and names a
 * warnings-only strict failure with `gated_by_warnings`, while `valid` stays
 * errors-only so existing consumers keep their contract.
 * `--fix` dispatches over the rule catalog by each rule's own `fixable`
 * metadata (#323) and reports what it did in `repairs[]` /
 * `repair_conflicts[]`; it never changes `valid`, `error_count`, or the
 * warning counts — the report describes what actually remains after the repairs.
 * It is rebuilt from the first snapshot plus the notes the pass actually wrote
 * (WS7-003), not by re-reading the whole vault.
 *
 * @example
 * ```typescript
 * await validateCommand({ json: true });
 * ```
 */
async function validateCommand(options: ValidateOptions = {}): Promise<void> {
  try {
    const config = loadConfig();
    const jsonMode = isJsonOutput(options);
    const vaultPath = validateVaultPath(config.vaultPath, { json: jsonMode });
    if (!vaultPath) return;

    if (!jsonMode) {
      console.log(`Validating vault: ${vaultPath}`);
      console.log();
    }

    const context = collectVault(vaultPath);
    let issues = runRules(context, VALIDATION_RULES);
    let reportContext = context;

    let repairs: RepairEntry[] = [];
    let conflicts: string[] = [];
    if (options.fix) {
      const repairResult = await applyFixes(vaultPath, context, issues, VALIDATION_RULES);
      repairs = repairResult.repairs;
      conflicts = repairResult.conflicts;
      if (repairs.length > 0) {
        // Re-validate the post-repair state without re-reading the whole vault
        // (WS7-003): only the notes this pass wrote are re-read, and the derived
        // views only when the pass rebuilt them. A full second `collectVault`
        // read every note twice to observe one repaired file.
        reportContext = recollectAfterRepairs(context, {
          writtenFiles: [...repairResult.written.keys()],
          derivedViewsRebuilt: repairResult.derivedViewsRebuilt,
        });
        issues = runRules(reportContext, VALIDATION_RULES);
      }
    }

    const errorCount = issues.filter((issue) => issue.severity === 'error').length;
    const warningCount = issues.filter((issue) => issue.severity === 'warning').length;
    // Old behavior: topic_count is the number of UNIQUE palee_ids, not the
    // number of topic notes (duplicates collapse to one entry).
    const uniqueTopicCount = new Set(reportContext.topics.map((topic) => topic.palee_id)).size;

    if (jsonMode) {
      const json = JSON.parse(
        formatJson(issues, {
          topicCount: uniqueTopicCount,
          fileCount: reportContext.files.length,
          strict: options.strict === true,
        })
      ) as Record<string, unknown>;
      if (options.fix) {
        json.repairs = repairs;
        json.repair_conflicts = conflicts;
      }
      console.log(JSON.stringify(json));
      if (errorCount > 0 || (options.strict && warningCount > 0)) {
        process.exitCode = ExitCode.Validation;
      }
      return;
    }

    console.log(`Found ${uniqueTopicCount} PALEE topics in ${reportContext.files.length} files`);
    console.log();

    if (options.fix) {
      for (const repair of repairs) {
        console.log(formatRepair(repair));
      }
      for (const conflict of conflicts) {
        console.error(`⚠ Skipped repair: ${sanitizeForDisplay(conflict)}`);
      }
      if (repairs.length === 0 && conflicts.length === 0) {
        console.log('Nothing to repair: --fix found no fixable issues.');
      }
      console.log();
    }

    // Human report (or the pass line) after any --fix repair summary.
    console.log(formatHuman(issues));

    if (errorCount > 0 || (options.strict && warningCount > 0)) {
      process.exitCode = ExitCode.Validation;
    }
  } catch (e: unknown) {
    // #325: `--json` / PALEE_JSON gets the same `{ error }` stderr payload as
    // the exit-2 vault path; the exit code is unchanged.
    emitError(e, options);
    process.exitCode = exitCodeFor(e);
    return;
  }
}

export { validateCommand };
export default validateCommand;

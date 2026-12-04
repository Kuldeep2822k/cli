import fs from 'fs';
import { loadConfig } from './config';
import { resolveVaultTarget } from './vault-echo';
import { ExitCode, exitCodeFor } from './exit-codes';
import { resolveTopicQuery } from './topic-query';
import { programName } from './program-name';
import { sanitizeForDisplay } from './display-safety';
import {
  loadTopics,
  loadTopicMetadata,
  parseFrontmatter,
  updateFrontmatter,
  computeFingerprint,
  atomicWrite,
} from '../storage';
import { formatLocalDateOnly } from '../engine/sm2';
import { buildReviewUpdate } from '../application/record-review';
import { NodeError, ReviewOptions } from '../types';

/**
 * CLI command handler for recording a spaced repetition (SM-2) review for a topic.
 *
 * @param topicQuery - The palee_id or title substring matching the target topic.
 * @param qualityStr - The SM-2 recall quality rating as a string ('0' through '5').
 * @param options - CLI flags; `force` records an early review without the #301 warning.
 * @returns Promise resolving when the review state is updated and saved.
 * @remarks Sets process.exitCode = 2 on invalid quality, missing vault, or missing/ambiguous topic,
 * process.exitCode = 4 on OCC lock conflicts, and process.exitCode = 5 on unexpected exceptions.
 * A review recorded before the note's stored `due_at` is still recorded and exits 0, but prints
 * an early-review warning unless `--force` is given.
 *
 * @example
 * ```typescript
 * await reviewCommand('topic-calculus', '5');
 * ```
 */
async function reviewCommand(topicQuery: string, qualityStr: string, options: ReviewOptions = {}): Promise<void> {
  try {
    if (!/^[0-5]$/.test(qualityStr)) {
      console.error('Error: Quality must be an integer from 0 to 5');
      process.exitCode = ExitCode.Usage;
      return;
    }
    const quality = parseInt(qualityStr, 10);

    const config = loadConfig();
    // A review rewrites the note it rates, so it names the vault it wrote into (#311).
    // `json: false` keeps PALEE_JSON from switching this human-only command's
    // vault refusal to JSON above prose results.
    const target = resolveVaultTarget(config, { json: false });
    if (!target) return;
    const vaultPath = target.vaultPath;
    // WS6-006: resolving a query needs only each note's identity — id, title,
    // path — and the metadata-only scan produces exactly those values without
    // reading a body or hashing one. The single note this command rewrites is
    // read in full below, so vault-wide body reads are not part of a review.
    const metadata = loadTopicMetadata(vaultPath);
    const resolution = resolveTopicQuery(metadata, topicQuery);

    if (resolution.kind === 'none') {
      console.error(`Error: No topic found matching "${topicQuery}"`);
      process.exitCode = ExitCode.Usage;
      return;
    }

    if (resolution.kind === 'ambiguous') {
      console.error(`Error: Multiple topics match "${topicQuery}":`);
      for (const c of resolution.candidates) {
        console.error(`  - ${sanitizeForDisplay(c.palee_id)}: ${sanitizeForDisplay(c.title)}`);
      }
      console.error('Please provide a more specific query.');
      process.exitCode = ExitCode.Usage;
      return;
    }

    // The resolved note is the only body this command needs, and
    // `loadTopics` with an explicit file list skips the vault walk entirely.
    // A note that resolved from metadata but cannot be read back now was
    // removed between the two passes — the same race the pre-write re-read
    // below reports as a conflict.
    const [topic] = loadTopics(vaultPath, { files: [resolution.topic.filePath] });
    if (topic === undefined) {
      const missingErr = new Error(
        `OCC conflict: Topic note ${sanitizeForDisplay(resolution.topic.filePath)} does not exist or was removed`
      ) as NodeError;
      missingErr.code = 'ECONFLICT';
      throw missingErr;
    }
    const { filePath } = topic;
    // The metadata pass resolved topic A; this body read must still be A. If the
    // path was replaced by topic B in between, both fingerprints below describe B
    // and the write would silently move B's schedule. The old full-snapshot path
    // caught this because resolution and the fingerprint came from one read.
    if (topic.palee_id !== resolution.topic.palee_id) {
      const identityErr = new Error(
        `OCC conflict: Topic note ${sanitizeForDisplay(resolution.topic.filePath)} changed from ${sanitizeForDisplay(resolution.topic.palee_id)} to ${sanitizeForDisplay(topic.palee_id)} after resolution`
      ) as NodeError;
      identityErr.code = 'ECONFLICT';
      throw identityErr;
    }
    if (topic.title !== resolution.topic.title) {
      const titleErr = new Error(
        `OCC conflict: Topic note ${sanitizeForDisplay(resolution.topic.filePath)} changed its title from "${sanitizeForDisplay(resolution.topic.title)}" to "${sanitizeForDisplay(topic.title)}" after resolution`
      ) as NodeError;
      titleErr.code = 'ECONFLICT';
      throw titleErr;
    }
    const initialFingerprint = computeFingerprint(topic.content);

    // OCC TOCTOU Protection: Re-read disk immediately prior to write
    let freshContent: string;
    try {
      if (!fs.existsSync(filePath)) {
        const err = new Error(`OCC conflict: Topic note ${filePath} does not exist`) as NodeError;
        err.code = 'ECONFLICT';
        throw err;
      }
      freshContent = fs.readFileSync(filePath, 'utf8');
    } catch (readErr: unknown) {
      if ((readErr as NodeError).code === 'ENOENT') {
        const conflictErr = new Error(`OCC conflict: Topic note ${filePath} does not exist or was removed`) as NodeError;
        conflictErr.code = 'ECONFLICT';
        throw conflictErr;
      }
      throw readErr;
    }

    const freshFingerprint = computeFingerprint(freshContent);

    if (initialFingerprint !== freshFingerprint) {
      const conflictErr = new Error(`OCC conflict: Topic note ${filePath} was modified concurrently during review`) as NodeError;
      conflictErr.code = 'ECONFLICT';
      throw conflictErr;
    }

    const { frontmatter: rawFm } = parseFrontmatter(freshContent);
    const frontmatter = rawFm || {};
    const reviewedAt = new Date();
    const { updates, newState, dueDate, early, currentDueAt } = buildReviewUpdate(frontmatter, quality, reviewedAt);

    const updatedContent = updateFrontmatter(freshContent, updates);

    await atomicWrite(vaultPath, filePath, updatedContent, freshFingerprint);

    console.log(`✓ Review recorded for ${sanitizeForDisplay(topic.title)}`);
    console.log(`  Quality: ${quality}`);
    console.log(`  New ease factor: ${newState.ease_factor}`);
    console.log(`  Next interval: ${newState.interval_days} day(s)`);
    console.log(`  Due: ${formatLocalDateOnly(dueDate)}`);
    console.log(`  Repetitions: ${newState.repetition}`);

    if (quality < 3) {
      console.log('  ⚠ Review failed - interval reset to 1 day');
    }

    // #301: the review is recorded either way (exit stays 0), but compounding
    // the interval on a note that was not due is schedule damage the learner
    // should see named. `--force` silences the notice, not the record.
    if (early && !options.force) {
      console.log(`  ⚠ Reviewed early - this note was not due until ${currentDueAt}; counting it now compounds the interval off-schedule`);
      console.log('  Pass --force to record early reviews without this warning.');
    }

  } catch (e: unknown) {
    const err = e as Error;
    console.error(`Error: ${err.message}`);
    // Corrupted on-disk SM-2 state is user-recoverable: point at the
    // repair path instead of leaving exit 5 as a dead end (BUG-003).
    if (/^Invalid (ease_factor|interval_days|repetition|lapses): (?!computed non-finite value)/.test(err.message)) {
      console.error(`Hint: this note's SM-2 review state is invalid. Run "${programName()} validate --fix" to repair it.`);
    }
    process.exitCode = exitCodeFor(e);
  }
}

export { reviewCommand };
export default reviewCommand;
